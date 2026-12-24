# rooms/management/commands/mix_room.py
# Command to produce the final MP4.
import json
import math
import re
import shutil
import subprocess
import tempfile
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from django.conf import settings
from django.core.files import File
from django.core.management.base import BaseCommand, CommandError

from rooms.models import Recording, RecordingSession

W = RecordingSession.State

FILE_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)-(.*)#(\w+)\.webm$"
)
CLUSTER_GAP = 1800          # s; larger gap = a different recording in the same dir
LEAD_TOLERANCE = 120        # s; how far a file may start before/after started_at


def _local_tz():
    return ZoneInfo(getattr(settings, "TIME_ZONE", "UTC"))


def _resolve_raw_dir(sess):
    """raw_dir is blank on rows created before the field was populated."""
    cands = []
    if sess.raw_dir:
        cands.append(Path(sess.raw_dir))
    base = getattr(settings, "XROOM_RECORDINGS_DIR", None)
    if base:
        if sess.room_id and sess.room.name:
            cands.append(Path(base) / sess.room.name)
        cands.append(Path(base))
    if sess.work_dir:
        cands.append(Path(sess.work_dir).parent)

    tried = []
    for c in cands:
        ok = c.is_dir() and next(c.rglob("*.webm"), None) is not None
        tried.append(f"{c} (dir={c.is_dir()}, webm={ok})")
        if ok:
            return c
    raise CommandError("no .webm files found; tried: " + "; ".join(tried))


def _resolve_work_dir(sess, raw):
    if sess.work_dir:
        w = Path(sess.work_dir)
    else:
        root = getattr(settings, "XROOM_MIX_WORK_DIR", None)
        w = (Path(root) if root else Path(tempfile.gettempdir()) / "xroom-rec") / f"session-{sess.pk}"
    w.mkdir(parents=True, exist_ok=True)
    return w


def _duration(j, path):
    """Duration in seconds; Galene's WebM muxer writes no header duration."""
    d = j.get("format", {}).get("duration")
    if d and d != "N/A":
        return float(d)
    for s in j.get("streams", []):
        d = s.get("duration")
        if d and d != "N/A":
            return float(d)
    # No duration anywhere: take the last packet pts.
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "packet=pts_time",
         "-of", "csv=p=0", str(path)],
        capture_output=True, text=True,
    ).stdout
    best = 0.0
    for line in out.splitlines():
        line = line.strip().rstrip(",")
        if not line or line == "N/A":
            continue
        try:
            best = max(best, float(line))
        except ValueError:
            pass
    return best


def _probe_streams(path):
    """Return (duration, has_video, has_audio) for one raw webm."""
    out = subprocess.run(
        ["ffprobe", "-v", "error",
         "-show_entries", "format=duration:stream=codec_type,duration",
         "-of", "json", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout
    j = json.loads(out)
    kinds = {s.get("codec_type") for s in j.get("streams", [])}
    return _duration(j, path), "video" in kinds, "audio" in kinds


def _build_filter(entries, canvas_w, canvas_h, fps, win):
    n = len(entries)
    cols = math.ceil(math.sqrt(n))
    rows = math.ceil(n / cols)
    cw, ch = canvas_w // cols, canvas_h // rows

    parts = []
    for e in entries:
        k = e["i"]
        vpad = (
            f",tpad=stop_mode=clone:stop_duration={e['pad']:.3f}"
            if e["pad"] > 0 else ""
        )
        parts.append(
            f"[{e['v']}:v]scale={cw}:{ch}:force_original_aspect_ratio=decrease,"
            f"pad={cw}:{ch}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps={fps}{vpad}[v{k}]"
        )
        parts.append(
            f"[{e['a']}:a]aresample=48000,"
            f"aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"apad=whole_dur={win:.3f}[a{k}]"
        )

    if n == 1:
        parts.append("[v0]null[vout]")
        parts.append("[a0]anull[aout]")
    else:
        layout = "|".join(f"{(k % cols) * cw}_{(k // cols) * ch}" for k in range(n))
        parts.append(
            "".join(f"[v{k}]" for k in range(n))
            + f"xstack=inputs={n}:layout={layout}:fill=black[vout]"
        )
        parts.append(
            "".join(f"[a{k}]" for k in range(n))
            + f"amix=inputs={n}:normalize=0,aresample=async=1[aout]"
        )
    return ";".join(parts)


class Command(BaseCommand):
    help = "Mix raw Galene streams of a RecordingSession into one MP4."

    def add_arguments(self, parser):
        parser.add_argument("--session", type=int, required=True)

    def handle(self, *args, **opts):
        sess = RecordingSession.objects.select_related("room").get(pk=opts["session"])
        if sess.state not in (W.FINALIZING, W.DONE):
            raise CommandError(f"session {sess.pk} is {sess.state}, not finalizing")
        if sess.state == W.DONE:
            return
        try:
            self._mix(sess)
        except Exception as e:
            sess.state = W.FAILED
            sess.error = str(e)[:300]
            sess.save(update_fields=["state", "error"])
            raise

    # ------------------------------------------------------------------ discovery
    def _discover(self, raw, started_at):
        tz = _local_tz()
        started_local = started_at.astimezone(tz)

        entries, skipped = [], []
        for p in sorted(raw.rglob("*.webm")):
            m = FILE_RE.match(p.name)
            if not m:
                skipped.append(p.name)
                continue
            try:
                ts = datetime.fromisoformat(m.group(1)).replace(tzinfo=tz)
            except ValueError:
                skipped.append(p.name)
                continue
            entries.append(
                {"ts": ts, "path": p, "user": m.group(2), "stream": m.group(3)}
            )

        if not entries:
            raise CommandError(
                f"no usable .webm in {raw} ({len(skipped)} skipped: {skipped[:5]})"
            )

        # A room dir accumulates several recordings; keep only the newest cluster.
        entries.sort(key=lambda e: e["ts"])
        cut = 0
        for i in range(1, len(entries)):
            if (entries[i]["ts"] - entries[i - 1]["ts"]).total_seconds() > CLUSTER_GAP:
                cut = i
        entries = entries[cut:]

        # started_at is authoritative. Only rebase if it is clearly stale.
        lead = (entries[0]["ts"] - started_local).total_seconds()
        if lead > LEAD_TOLERANCE:
            base = entries[0]["ts"]
            self.stdout.write(self.style.WARNING(
                f"started_at {started_local} is {lead:.0f}s before first file; "
                f"rebasing t0 to {base}"
            ))
        else:
            base = started_local

        lanes, used = {}, []
        for e in entries:
            g0 = (e["ts"] - base).total_seconds()
            if g0 < -LEAD_TOLERANCE:
                skipped.append(e["path"].name)      # pre-session leftover
                continue
            dur, has_v, has_a = _probe_streams(e["path"])
            if dur <= 0:
                skipped.append(e["path"].name)
                continue
            if not has_v and not has_a:
                skipped.append(e["path"].name)
                continue
            lane = lanes.setdefault(
                (e["user"], e["stream"]),
                {"user": e["user"], "stream": e["stream"], "pieces": []},
            )
            # flags are per piece: a lane's files are not all muxed alike
            lane["pieces"].append({
                "path": e["path"], "g0": g0, "dur": dur,
                "has_video": has_v, "has_audio": has_a,
            })
            used.append(e["path"])

        if skipped:
            self.stdout.write(self.style.WARNING(
                f"skipped {len(skipped)} file(s): {skipped[:5]}"
            ))
        for lane in lanes.values():
            lane["pieces"].sort(key=lambda x: x["g0"])
        self.stdout.write(f"t0={base.isoformat()} lanes={len(lanes)} files={len(used)}")
        return list(lanes.values()), used

    # ------------------------------------------------------------------ segments
    def _blank_segment(self, seg, canvas_w, canvas_h, fps, win):
        cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-t", f"{win:.3f}",
            "-i", f"color=c=black:s={canvas_w}x{canvas_h}:r={fps}",
            "-f", "lavfi", "-t", f"{win:.3f}", "-i", "anullsrc=r=48000:cl=stereo",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "27",
            "-pix_fmt", "yuv420p", "-r", str(fps),
            "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "2",
            "-movflags", "+faststart", str(seg),
        ]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise CommandError(f"ffmpeg blank segment failed: {r.stderr[-500:]}")

    # ------------------------------------------------------------------ mixing
    def _mix(self, sess):
        win = float(getattr(settings, "XROOM_MIX_WINDOW_SECONDS", 60))
        canvas = getattr(settings, "XROOM_MIX_CANVAS", (1280, 720))
        if isinstance(canvas, str):
            canvas = canvas.split("x")
        canvas_w, canvas_h = int(canvas[0]), int(canvas[1])
        canvas_w -= canvas_w % 2
        canvas_h -= canvas_h % 2
        fps = int(getattr(settings, "XROOM_MIX_FPS", 25))

        raw = _resolve_raw_dir(sess)
        work = _resolve_work_dir(sess, raw)
        self.stdout.write(f"raw={raw} work={work}")

        streams, used = self._discover(raw, sess.started_at)
        if not streams:
            raise CommandError(f"no raw streams found in {raw}")

        pieces = sorted(
            ((p["path"], p["g0"], p["dur"], p["has_video"], p["has_audio"])
             for s in streams for p in s["pieces"]),
            key=lambda x: (x[1], str(x[0])),
        )
        total = max(g0 + dur for _, g0, dur, _, _ in pieces)
        nwin = max(1, math.ceil(total / win))

        for n in range(sess.windows_done, nwin):
            t0, t1 = n * win, (n + 1) * win
            active = [x for x in pieces if x[1] + x[2] > t0 and x[1] < t1]
            seg = work / f"seg-{n:04d}.mp4"

            if not active:
                self._blank_segment(seg, canvas_w, canvas_h, fps, win)
                sess.windows_done = n + 1
                sess.save(update_fields=["windows_done"])
                continue

            cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
            n_inputs, entries = 0, []

            for k, (path, g0, dur, has_v, has_a) in enumerate(active):
                into = max(0.0, t0 - g0)
                length = max(0.05, min(t1 - t0, g0 + dur - t0))

                cmd += ["-ss", f"{into:.3f}", "-t", f"{length:.3f}", "-i", str(path)]
                real_idx = n_inputs
                n_inputs += 1
                v_idx = real_idx if has_v else None
                a_idx = real_idx if has_a else None

                if v_idx is None:
                    cmd += ["-f", "lavfi", "-t", f"{length:.3f}",
                            "-i", f"color=c=black:s={canvas_w}x{canvas_h}:r={fps}"]
                    v_idx = n_inputs
                    n_inputs += 1
                if a_idx is None:
                    cmd += ["-f", "lavfi", "-t", f"{length:.3f}",
                            "-i", "anullsrc=r=48000:cl=stereo"]
                    a_idx = n_inputs
                    n_inputs += 1

                entries.append({"i": k, "v": v_idx, "a": a_idx,
                                "pad": max(0.0, win - length)})

            filters = _build_filter(entries, canvas_w, canvas_h, fps, win)
            cmd += [
                "-filter_complex", filters,
                "-map", "[vout]", "-map", "[aout]",
                "-t", f"{win:.3f}",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "27",
                "-pix_fmt", "yuv420p", "-r", str(fps),
                "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "2",
                "-movflags", "+faststart", str(seg),
            ]
            r = subprocess.run(cmd, capture_output=True, text=True)
            if r.returncode != 0:
                raise CommandError(f"ffmpeg seg {n} failed: {r.stderr[-800:]}")

            sess.windows_done = n + 1
            sess.save(update_fields=["windows_done"])

        missing = [n for n in range(nwin) if not (work / f"seg-{n:04d}.mp4").exists()]
        if missing:
            raise CommandError(f"segments missing: {missing[:10]}")

        listing = work / "list.txt"
        listing.write_text("".join(f"file 'seg-{n:04d}.mp4'\n" for n in range(nwin)))
        final = work / "final.mp4"
        r = subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
             "-f", "concat", "-safe", "0", "-i", str(listing),
             "-c", "copy", "-movflags", "+faststart", str(final)],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            raise CommandError(f"ffmpeg concat failed: {r.stderr[-800:]}")

        with open(final, "rb") as fh:
            rec = Recording.objects.create(room=sess.room)
            rec.file.save(f"session-{sess.pk}.mp4", File(fh), save=True)

        sess.recording = rec
        sess.state = W.DONE
        sess.error = ""
        sess.save(update_fields=["recording", "state", "error"])

        if getattr(settings, "XROOM_MIX_CLEANUP", False):
            for p in used:                       # only the files this run consumed
                p.unlink(missing_ok=True)
        shutil.rmtree(work, ignore_errors=True)
