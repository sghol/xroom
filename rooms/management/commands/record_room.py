# rooms/management/commands/record_room.py
"""
Server-side room recorder. Normally started by the record button
(members.views.recording_start); you can also run it by hand for testing:

    python manage.py record_room <slug> --url http://127.0.0.1:8000 --seconds 30

A bot opens the real xroom page in Chromium on a virtual screen (Xvfb), joins
the room as a presenter-role member, and ffmpeg films that screen plus the
browser's audio. It stops when: the operator presses stop (RecordingJob
.stop_requested), the room has been empty for XROOM_REC_IDLE_MINUTES,
XROOM_REC_MAX_HOURS passed, or --seconds elapsed. Result = a Recording.

Needs: Xvfb, ffmpeg, pactl (PipeWire-pulse or PulseAudio), Playwright + a
Chromium, and a Persian-capable font on the server (e.g. fonts-noto-core).
"""

import importlib
import json
import os
import secrets
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from django.conf import settings
from django.core.files import File
from django.core.management.base import BaseCommand, CommandError
from django.urls import reverse
from django.utils import timezone

from members.models import Member
from rooms.models import Recording, RecordingJob, Room

# Playwright's sync API runs an asyncio loop in this thread, and Django's ORM
# refuses to run next to a running loop. This process is single-threaded, so
# it is safe to allow.
os.environ.setdefault("DJANGO_ALLOW_ASYNC_UNSAFE", "true")

# Use <project>/.browsers for Playwright's Chromium when it exists, so the bot does
# not depend on the service environment (or on a home directory) being set up.
_local_browsers = Path(settings.BASE_DIR) / ".browsers"
if "PLAYWRIGHT_BROWSERS_PATH" not in os.environ and _local_browsers.is_dir():
    os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(_local_browsers)

# ---- the one and only quality profile (no menu, tune here) ----
W, H, FPS = 960, 540, 10  # small, still readable text/PDF
CRF = 30  # higher = smaller file
MAXRATE, BUFSIZE = "800k", "1600k"  # hard cap on busy scenes (~350 MB/hour worst case)
AUDIO_KBPS = 64
UI_ROOM = 200  # extra virtual-screen height for the browser's own tab bar / address bar

BOT_USERNAME = "xroom-recorder"
S = RecordingJob.State


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def sh(*cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


class Command(BaseCommand):
    help = "Record a room with a headless-browser bot (server side)."
    job = None

    def add_arguments(self, parser):
        parser.add_argument("slug")
        parser.add_argument("--url", required=True, help="base URL the bot opens")
        parser.add_argument(
            "--job", type=int, default=0, help="RecordingJob id (set by the button)"
        )
        parser.add_argument(
            "--seconds", type=int, default=0, help="auto-stop (0 = no limit)"
        )
        parser.add_argument("--keep", action="store_true", help="keep temp files")
        parser.add_argument(
            "--browser-path",
            default=None,
            help="chromium binary, e.g. /usr/bin/chromium",
        )

    # ---------------- job bookkeeping ----------------
    def job_update(self, **fields):
        if self.job:
            RecordingJob.objects.filter(id=self.job.id).update(**fields)

    def stop_requested(self):
        return (
            bool(self.job)
            and RecordingJob.objects.filter(
                id=self.job.id, stop_requested=True
            ).exists()
        )

    # ---------------- entry ----------------
    def handle(self, *args, slug, url, job, seconds, keep, browser_path, **opts):
        for tool in ("Xvfb", "ffmpeg", "pactl"):
            if not shutil.which(tool):
                raise CommandError(f"missing on server: {tool}")
        try:
            from playwright.sync_api import sync_playwright  # noqa: F401
        except ImportError:
            raise CommandError("playwright is not installed")

        room = Room.objects.filter(slug=slug, status=Room.Status.ACTIVE).first()
        if not room:
            raise CommandError("room not found / inactive")
        if not room.allow_recording:
            raise CommandError("allow_recording is off for this room")
        if job:
            self.job = RecordingJob.objects.filter(id=job, room=room).first()
            if not self.job:
                raise CommandError("job not found")
            self.job_update(pid=os.getpid(), last_seen=timezone.now())

        try:
            rec = self.record(
                room,
                url.rstrip("/"),
                seconds,
                keep,
                browser_path or getattr(settings, "XROOM_BROWSER_PATH", None),
            )
        except BaseException as e:  # incl. CommandError / KeyboardInterrupt
            log(f"FAILED: {e!r}")
            self.job_update(state=S.FAILED, error=str(e)[:300], ended_at=timezone.now())
            raise
        self.job_update(state=S.DONE, ended_at=timezone.now(), recording=rec)
        if rec:
            log(f"saved {rec.file.name}")
        else:
            log("cancelled before recording started")

    # ---------------- the recorder ----------------
    def record(self, room, base, seconds, keep, browser_path):
        from playwright.sync_api import sync_playwright

        slug = room.slug
        max_hours = getattr(settings, "XROOM_REC_MAX_HOURS", 4)
        idle_min = getattr(settings, "XROOM_REC_IDLE_MINUTES", 10)  # 0 = off
        session_key = self.make_bot_session(room)

        tmp = Path(
            tempfile.mkdtemp(
                prefix="xroom-rec-", dir=getattr(settings, "XROOM_REC_TMP", None)
            )
        )
        raw, out = tmp / "raw.mkv", tmp / "out.mp4"
        stop = threading.Event()
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, lambda *_: stop.set())

        xvfb = ff = None
        audio_cleanup = lambda: None  # noqa: E731
        try:
            # 1) virtual screen; -displayfd picks a free display, no races
            rfd, wfd = os.pipe()
            xvfb = subprocess.Popen(
                [
                    "Xvfb",
                    "-displayfd",
                    str(wfd),
                    "-screen",
                    "0",
                    f"{W}x{H + UI_ROOM}x24",
                    "-nolisten",
                    "tcp",
                ],
                pass_fds=(wfd,),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            os.close(wfd)
            num = os.read(rfd, 16).decode().strip()
            os.close(rfd)
            if not num:
                raise CommandError("Xvfb did not start")
            display = f":{num}"

            # 2) private audio sink: only this browser plays into it
            audio_env, sink, audio_cleanup = self.start_audio(tmp)
            env = {**os.environ, "DISPLAY": display, **audio_env}

            args = [
                "--window-position=0,0",
                f"--window-size={W},{H + UI_ROOM}",
                "--force-device-scale-factor=1",
                "--autoplay-policy=no-user-gesture-required",
                "--disable-infobars",
                "--noerrdialogs",
                "--disable-dev-shm-usage",
                "--lang=fa-IR",  # UI language = page language, so no "translate?" offer
                "--disable-features=Translate,TranslateUI",
                "--no-first-run",
                "--no-default-browser-check",
                "--hide-crash-restore-bubble",
                "--disable-session-crashed-bubble",
                "--disable-save-password-bubble",
                "--password-store=basic",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
            ]
            # root can't use Chromium's sandbox; Ubuntu 23.10+/24.04 also blocks it for
            # normal users (AppArmor) -> opt in with XROOM_BOT_NO_SANDBOX=1 on such servers
            if (hasattr(os, "geteuid") and os.geteuid() == 0) or getattr(
                settings, "XROOM_BOT_NO_SANDBOX", False
            ):
                args.append("--no-sandbox")

            # fresh profile with "offer to translate" OFF and Persian as a known
            # language: this is the real setting behind the translate bubble
            profile = tmp / "profile"
            (profile / "Default").mkdir(parents=True)
            (profile / "Default" / "Preferences").write_text(
                json.dumps(
                    {
                        "translate": {"enabled": False},
                        "translate_blocked_languages": ["fa", "en"],
                        "intl": {"accept_languages": "fa-IR,fa,en-US"},
                        "credentials_enable_service": False,
                        "profile": {"password_manager_enabled": False},
                        "browser": {"check_default_browser": False},
                    }
                )
            )

            with sync_playwright() as pw:
                ctx = pw.chromium.launch_persistent_context(
                    str(profile),
                    headless=False,  # headed, but inside Xvfb → real rendering + audio
                    executable_path=browser_path,
                    env=env,
                    ignore_default_args=[
                        "--enable-automation"
                    ],  # no "controlled by" bar
                    args=args,
                    no_viewport=True,
                    locale="fa-IR",
                )
                ctx.add_cookies(
                    [
                        {
                            "name": settings.SESSION_COOKIE_NAME,
                            "value": session_key,
                            "url": base,
                        }
                    ]
                )
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                page.on("close", lambda *_: stop.set())
                page.on("crash", lambda *_: stop.set())
                page.goto(base + reverse("room_session", kwargs={"slug": slug}))
                page.wait_for_function(
                    "() => typeof joined !== 'undefined' && joined", timeout=40_000
                )
                # same compact layout the old client recorder used
                page.evaluate("() => document.body.classList.add('xroom-recording')")
                time.sleep(2)  # let whiteboard / file state land (late-joiner sync)

                if stop.is_set() or self.stop_requested():
                    ctx.close()
                    return None  # cancelled before the first frame

                # The browser draws its own tab bar / address bar above the page.
                # Make the window exactly tall enough that the PAGE is W x H, then
                # film only the page area (no window manager needed).
                measure = lambda: page.evaluate(  # noqa: E731
                    """() => ({iw: innerWidth, ih: innerHeight, ow: outerWidth,
                               oh: outerHeight, sx: screenX, sy: screenY})"""
                )
                geo = measure()
                try:
                    cdp = ctx.new_cdp_session(page)
                    wid = cdp.send("Browser.getWindowForTarget")["windowId"]
                    cdp.send(
                        "Browser.setWindowBounds",
                        {
                            "windowId": wid,
                            "bounds": {
                                "windowState": "normal",
                                "left": 0,
                                "top": 0,
                                "width": W,
                                "height": H + (geo["oh"] - geo["ih"]),
                            },
                        },
                    )
                    time.sleep(1)
                    geo = measure()
                except Exception as e:
                    log(f"could not resize the window ({e!r}), cropping as is")
                SH = H + UI_ROOM
                ox = max(0, geo["sx"] + (geo["ow"] - geo["iw"]) // 2)
                oy = max(0, geo["sy"] + (geo["oh"] - geo["ih"]))
                cw = min(geo["iw"], W - ox) // 2 * 2  # x264 needs even sizes
                ch = min(geo["ih"], SH - oy) // 2 * 2
                log(
                    f"browser: outer {geo['ow']}x{geo['oh']}, page {geo['iw']}x{geo['ih']}, "
                    f"page offset {ox},{oy} -> recording {cw}x{ch}"
                )

                # 3) film the virtual screen + the private sink
                ff = subprocess.Popen(
                    [
                        "ffmpeg",
                        "-hide_banner",
                        "-loglevel",
                        "warning",
                        "-y",
                        "-f",
                        "x11grab",
                        "-draw_mouse",
                        "0",
                        "-framerate",
                        str(FPS),
                        "-video_size",
                        f"{cw}x{ch}",
                        "-i",
                        f"{display}.0+{ox},{oy}",
                        "-f",
                        "pulse",
                        "-i",
                        f"{sink}.monitor",
                        "-c:v",
                        "libx264",
                        "-preset",
                        "ultrafast",
                        "-crf",
                        str(CRF),
                        "-maxrate",
                        MAXRATE,
                        "-bufsize",
                        BUFSIZE,
                        "-pix_fmt",
                        "yuv420p",
                        "-g",
                        str(FPS * 3),
                        "-c:a",
                        "aac",
                        "-b:a",
                        f"{AUDIO_KBPS}k",
                        "-ac",
                        "1",
                        "-ar",
                        "44100",
                        "-af",
                        "aresample=async=1:first_pts=0",
                        str(raw),  # mkv: survives a crash; remuxed to mp4 below
                    ],
                    stdin=subprocess.PIPE,
                    env=env,
                    start_new_session=True,
                )
                t0 = time.time()
                self.job_update(
                    state=S.RECORDING,
                    started_at=timezone.now(),
                    last_seen=timezone.now(),
                )
                log(f"recording {slug} (max {max_hours}h, idle stop {idle_min}min)")

                last_beat = last_log = t0
                last_users = t0 - 10  # first check after ~5s
                last_cams = None
                alone_since = None
                while not stop.is_set():
                    now = time.time()
                    if ff.poll() is not None:
                        log("ffmpeg stopped early")
                        break
                    if seconds and now - t0 >= seconds:
                        log("--seconds reached")
                        break
                    if now - t0 >= max_hours * 3600:
                        log("max duration reached")
                        break
                    if self.stop_requested():
                        log("stop requested")
                        break
                    if now - last_beat >= 5:
                        self.job_update(last_seen=timezone.now())
                        last_beat = now
                    if now - last_users >= 15:
                        last_users = now
                        try:
                            n = page.evaluate(
                                "() => Object.keys(sc.users || {}).length"
                            )
                        except Exception:
                            n = None
                        if now - last_log >= 60:
                            log(f"users in room (incl. bot): {n}")
                            last_log = now
                        # what media does the bot actually receive? (logged when it changes)
                        try:
                            cams = page.evaluate("""() => ({
                                down: Object.values(sc.down || {}).map(s => s.label),
                                tiles: [...document.querySelectorAll('.cam-tile video')]
                                    .map(v => v.videoWidth + 'x' + v.videoHeight),
                            })""")
                        except Exception:
                            cams = None
                        if cams != last_cams:
                            log(f"streams received: {cams}")
                            last_cams = cams
                        if idle_min and n is not None and n <= 1:
                            alone_since = alone_since or now
                            if now - alone_since >= idle_min * 60:
                                log("room empty, stopping")
                                break
                        else:
                            alone_since = None
                    stop.wait(1)

                self.job_update(state=S.STOPPING, last_seen=timezone.now())
                self.finish_ffmpeg(ff)
                try:
                    ctx.close()
                except Exception:
                    pass

            # 4) mkv → faststart mp4, save as a normal Recording
            if not raw.exists() or raw.stat().st_size < 1024:
                raise CommandError("nothing was recorded")
            r = sh(
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(raw),
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                str(out),
            )
            if r.returncode:
                raise CommandError(f"remux failed: {r.stderr.strip()}")
            name = f"{slug}-{timezone.now():%Y-%m-%d-%H-%M-%S}.mp4"
            with open(out, "rb") as fh:
                rec = Recording(room=room)
                rec.file.save(name, File(fh), save=True)
            return rec
        finally:
            if ff and ff.poll() is None:
                ff.kill()
            audio_cleanup()
            if xvfb:
                xvfb.terminate()
            if keep:
                log(f"temp files kept in {tmp}")
            else:
                shutil.rmtree(tmp, ignore_errors=True)

    # ---------------- helpers ----------------
    @staticmethod
    def finish_ffmpeg(ff):
        try:
            ff.stdin.write(b"q")  # graceful: lets ffmpeg write the file trailer
            ff.stdin.flush()
        except Exception:
            ff.terminate()
        try:
            ff.wait(timeout=30)
        except subprocess.TimeoutExpired:
            ff.kill()

    @staticmethod
    def start_audio(tmp):
        """-> (env for browser+ffmpeg, sink name, cleanup).
        1) a PRIVATE PulseAudio daemon per recording: works on a headless
           server with no desktop session and keeps parallel jobs apart;
        2) otherwise the user's own PipeWire/PulseAudio session (dev machine)."""
        if shutil.which("pulseaudio"):
            d = tmp / "pulse"
            d.mkdir()
            sock = d / "native"
            penv = {
                **os.environ,
                "PULSE_RUNTIME_PATH": str(d),
                "PULSE_STATE_PATH": str(d),
                "PULSE_CONFIG_PATH": str(d),
            }
            r = subprocess.run(
                [
                    "pulseaudio",
                    "-n",
                    "--daemonize=yes",
                    "--exit-idle-time=-1",
                    "--use-pid-file=no",
                    "--log-target=stderr",
                    "-L",
                    f"module-native-protocol-unix socket={sock} auth-anonymous=1",
                    "-L",
                    "module-null-sink sink_name=xroom",
                ],
                env=penv,
                capture_output=True,
                text=True,
            )
            for _ in range(50):
                if sock.exists():
                    break
                time.sleep(0.1)
            if r.returncode == 0 and sock.exists():
                server = f"unix:{sock}"
                return (
                    {"PULSE_SERVER": server, "PULSE_SINK": "xroom"},
                    "xroom",
                    lambda: sh("pactl", "-s", server, "exit"),
                )
            log(
                f"private pulseaudio failed, using the session one: {r.stderr.strip()[:200]}"
            )

        sink = f"xroom_{os.getpid()}"
        r = sh("pactl", "load-module", "module-null-sink", f"sink_name={sink}")
        if r.returncode:
            raise CommandError(f"audio sink failed: {r.stderr.strip()}")
        mod = r.stdout.strip()
        return {"PULSE_SINK": sink}, sink, lambda: sh("pactl", "unload-module", mod)

    @staticmethod
    def make_bot_session(room):
        """A presenter-role Member (NOT operator, so it can't satisfy
        'require operator') + a ready-made Django session for it."""
        bot, _ = Member.objects.get_or_create(
            username=BOT_USERNAME,
            defaults=dict(
                password=secrets.token_urlsafe(24),
                display_name="ضبط کلاس",
                role=Member.Role.PRESENTER,
                status=Member.Status.ACTIVE,
            ),
        )
        room.members.add(bot)
        store = importlib.import_module(settings.SESSION_ENGINE).SessionStore()
        store["member_id"] = bot.id
        store.save()
        return store.session_key
