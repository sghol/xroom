# xroom — server setup (with the recording bot)

Keep this file in the repo. It lists everything the server needs so that
setting up a new machine is a checklist, not an investigation.

**Covers:** Debian/Ubuntu packages, the app user, Playwright's Chromium (including
how to get it when the download is blocked), the systemd service, settings, the
deploy script, tests and troubleshooting.
**Does not cover:** installing Galene, the nginx site config, TLS certificates.
Copy those from the old server.

---

## 1. How recording works (so the requirements make sense)

The record button calls Django. Django starts `manage.py record_room` in the
background. That command:

1. starts a virtual screen (**Xvfb**) and a private sound card (**PulseAudio**),
2. opens the real room page in **Chromium** on that screen and joins the room as
   the member `xroom-recorder` (name shown: «ضبط کلاس», role presenter),
3. films the page + the browser's sound with **ffmpeg**,
4. on stop saves an `.mp4` as a normal `Recording`.

Nobody's browser is involved in the recording. Everything runs on the server,
as the same user as the app, so the server needs a real browser and these tools.

## 2. Assumptions

| Item | Value |
|---|---|
| OS | Debian / Ubuntu (`apt`) |
| App folder | `/opt/xroom` (git checkout) |
| App user | `xroom` (owns `/opt/xroom`) |
| Service | `xroom.service` (gunicorn) |
| Python env | `/opt/xroom/.venv` (created by `uv sync`) |
| Public URL | `https://live.artanlms.ir` (change for the new domain) |
| Database | SQLite `db.sqlite3` in the app folder |

If any of these change on the new server, adjust the commands below.

## 3. System packages (once, as root)

```bash
apt update
apt install -y libatomic1 xvfb ffmpeg pulseaudio pulseaudio-utils \
               fonts-noto-core fonts-noto-ui-core
```

- `libatomic1` — needed by Playwright's own Node.js (without it:
  `libatomic.so.1: cannot open shared object file`).
- `xvfb` — virtual screen. `ffmpeg` — the recorder.
- `pulseaudio`, `pulseaudio-utils` — private audio per recording (`pactl`).
- `fonts-noto-*` — fallback fonts so Persian text never turns into boxes.

`openbox` is **not** needed.

## 4. App user and code

```bash
# only if the user does not exist yet
useradd --system --create-home --home-dir /opt/xroom --shell /usr/sbin/nologin xroom

cd /opt
git clone <YOUR_REPO_URL> xroom        # or copy the project here
chown -R xroom: /opt/xroom
```

Install Python dependencies (this also installs `playwright`):

```bash
cd /opt/xroom
sudo -u xroom uv sync
```

If `uv` complains about a cache or home folder, add
`UV_CACHE_DIR=/opt/xroom/.cache/uv` to the command (`sudo -u xroom env UV_CACHE_DIR=... uv sync`).

## 5. `.env` on the server

```
ENVIRONMENT="prod"
```

That is all that is required. `settings.py` switches the Galene URLs and the bot's
base URL on `ENVIRONMENT`. Optional:

```
XROOM_BOT_NO_SANDBOX=1     # only if Chromium refuses to start with a "sandbox" error
```

## 6. Chromium for Playwright

The bot uses Playwright's Chromium, stored **inside the project** in
`/opt/xroom/.browsers` (the bot finds that folder by itself).

### 6.1 System libraries for Chromium (as root, once)

```bash
/opt/xroom/.venv/bin/playwright install-deps chromium
```

### 6.2 The browser itself

Try the normal download first, as the app user:

```bash
sudo -u xroom env PLAYWRIGHT_BROWSERS_PATH=/opt/xroom/.browsers \
  /opt/xroom/.venv/bin/playwright install chromium
```

**If it fails with `403 ... not available in your location`** (it did on the old
server: `cdn.playwright.dev` refuses some locations), use one of these:

**A. Try a mirror** (not guaranteed to have the exact build):

```bash
sudo -u xroom env PLAYWRIGHT_BROWSERS_PATH=/opt/xroom/.browsers \
  PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright \
  /opt/xroom/.venv/bin/playwright install chromium
```

**B. Copy it from a computer where the download works** (always works):

```bash
# on your own computer (find the folder name with: ls ~/.cache/ms-playwright/)
tar -C ~/.cache/ms-playwright -czf chromium.tar.gz chromium-NNNN

# send it (SSH here uses port 9011; change PORT/IP for the new server)
rsync -avP -e "ssh -p PORT" chromium.tar.gz root@SERVER_IP:/tmp/

# on the server
mkdir -p /opt/xroom/.browsers
tar -xzf /tmp/chromium.tar.gz -C /opt/xroom/.browsers
chown -R xroom: /opt/xroom/.browsers
rm /tmp/chromium.tar.gz
```

`chromium-NNNN` is tied to the **Playwright version** in `uv.lock` (it was
`chromium-1260`). If the folder name is wrong, the bot fails with
`Executable doesn't exist at .../chromium-NNNN/...` and that message names the
folder it wants. It only changes when Playwright is upgraded.

**C. Debian only:** `apt install chromium`, then in `settings.py` set
`XROOM_BROWSER_PATH = "/usr/bin/chromium"`. (On Ubuntu `chromium` is a snap; use A or B.)

### 6.3 Check it can start

```bash
ldd /opt/xroom/.browsers/chromium-NNNN/chrome-linux64/chrome | grep "not found"
```

Prints nothing = all libraries present. If it lists some, repeat 6.1.

Do **not** put a `playwright install` line in `deploy.sh`: on a blocked server it
fails and (with `set -e`) stops every deploy.

## 7. Folders

```bash
mkdir -p /var/tmp/xroom-rec && chown xroom: /var/tmp/xroom-rec   # raw file while recording
```

`/opt/xroom/logs/` is created by the app (one log per recording).

## 8. Settings used by recording (`config/settings.py`)

```python
XROOM_BOT_BASE_URL = "https://live.artanlms.ir" if IS_PROD else ""  # CHANGE the domain
XROOM_MAX_RECORDINGS = 2      # simultaneous recordings on this server
XROOM_REC_MAX_HOURS = 4       # hard time limit per recording
XROOM_REC_IDLE_MINUTES = 0    # stop when the room is empty; 0 = off
XROOM_BOT_NO_SANDBOX = os.environ.get("XROOM_BOT_NO_SANDBOX") == "1"
XROOM_REC_TMP = "/var/tmp/xroom-rec" if IS_PROD else None
```

The bot must open the **public** address (nginx → app), not `127.0.0.1`,
so the page, static files and the Galene connection work exactly as for users.

## 9. systemd service

Add a drop-in (`systemctl edit xroom`). Paste **between** the comment lines at the top:

```ini
[Service]
Environment=PLAYWRIGHT_BROWSERS_PATH=/opt/xroom/.browsers
Environment=HOME=/opt/xroom
KillMode=process
```

```bash
systemctl daemon-reload && systemctl restart xroom
systemctl show xroom -p Environment -p KillMode      # verify
```

`KillMode=process` means a restart/deploy does **not** kill a recording that is
running. Without it, deploying during a class would end the recording.

## 10. `deploy.sh`

```bash
#!/usr/bin/env bash
set -euo pipefail
cd /opt/xroom

sudo -u xroom git pull origin master
sudo -u xroom uv sync
sudo -u xroom .venv/bin/python manage.py migrate
sudo -u xroom .venv/bin/python manage.py collectstatic --noinput
systemctl restart xroom
```

The migration for `RecordingJob` must be committed in git, or the table will not
exist on the server.

## 11. First test

1. Open the site, log in to a test room as the teacher (operator/presenter).
   The room needs **allow recording** on (admin).
2. Press record → «در حال آماده‌سازی» (20–40 s) → timer. Talk/draw for a minute.
3. Press stop → «در حال ذخیره» → the file appears in the room's recordings list.

Manual run (shows errors on screen; join a room first):

```bash
cd /opt/xroom
sudo -u xroom env HOME=/opt/xroom PLAYWRIGHT_BROWSERS_PATH=/opt/xroom/.browsers \
  .venv/bin/python manage.py record_room ROOM_SLUG \
  --url https://live.artanlms.ir --seconds 30 --keep
```

Where to look when something is wrong:

```bash
ls -t /opt/xroom/logs/*.log | head -1 | xargs tail -n 40        # newest bot log
cd /opt/xroom && sudo -u xroom .venv/bin/python manage.py shell -c \
 "from rooms.models import RecordingJob as J; [print(j.id,j.state,j.error) for j in J.objects.order_by('-id')[:5]]"
```

## 12. Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| `Executable doesn't exist at .../chromium-NNNN/...` | browser missing, or wrong version folder, or wrong path | section 6; the message names the folder it wants |
| `libatomic.so.1: cannot open shared object file` | package missing | `apt install libatomic1` |
| `403 ... not available in your location` | Playwright CDN blocked | section 6.2 A / B / C |
| `No usable sandbox` / sandbox crash | Ubuntu 23.10+ blocks Chromium's sandbox | `XROOM_BOT_NO_SANDBOX=1` in `.env`, restart |
| `error while loading shared libraries` (chrome) | system libs missing | `playwright install-deps chromium` |
| `audio sink failed` | PulseAudio missing / won't start | `apt install pulseaudio pulseaudio-utils` |
| `missing on server: Xvfb` / `ffmpeg` / `pactl` | package missing | section 3 |
| `ERR_CONNECTION_RESET` / wrong site | `XROOM_BOT_BASE_URL` points to another server | fix it (prod only); must be this server's public URL |
| button stuck on «در حال آماده‌سازی» | bot crashed at start | read the newest log; a dead bot is marked failed after ~2 min |
| `nothing was recorded` | ffmpeg failed | the log shows ffmpeg's message |
| `spawn failed: ...` | Django could not start the bot | the error is stored on the job (query above) |
| no webcams in the video | nobody had a camera on | check that a camera is on and the log line `streams received` |

## 13. Capacity and housekeeping

- Each recording runs a full Chromium + ffmpeg. Measure one real recording with
  `top`, then set `XROOM_MAX_RECORDINGS` from the result.
- Video profile (1280×720, 15 fps, ~800 kbps max) is constants at the top of
  `rooms/management/commands/record_room.py`. At most ~350 MB per hour.
- Recordings live in `media/recordings/YYYY/MM/`. Watch free disk (`df -h`).
- Old logs in `logs/` can be deleted any time.
- A recording whose bot died (server rebooted, process killed) is marked failed
  automatically; the room is free again after about 2 minutes.

## 14. Moving to a new server — checklist

1. Section 3 (packages), section 4 (user + code), section 6 (browser).
2. Copy from the old server: `.env`, `db.sqlite3`, `media/`, the Galene data/config,
   the nginx site config and certificates.
3. Section 7 (folders), section 9 (service drop-in), section 8 (change the domain in settings).
4. `./deploy.sh`, then the first test (section 11).
5. Point DNS to the new server only after the test passes.

## 15. Before real production (open items)

- `DEBUG = True` in `settings.py` → set to `False`. Then nginx must serve `/media/`
  itself (the app only serves media through Django while `DEBUG` is on).
- `SECRET_KEY`, `GALENE_JWT_SECRET`, `GALENE_ADMIN_PASSWORD` are written in the
  code → move them into the server's `.env` and change them.
- The bot appears in the user list as «ضبط کلاس» (visible sign that the class is
  being recorded). Hide it only if that is intended.
