#!/usr/bin/env bash
set -euo pipefail

run() { sudo -u xroom -H bash -c "cd /opt/xroom && $*"; }

run git pull --ff-only
run uv sync --frozen --no-dev
run cp db.sqlite3 db.sqlite3.bak
run .venv/bin/python manage.py migrate --noinput
run .venv/bin/python manage.py collectstatic --noinput
systemctl restart xroom
systemctl is-active xroom
