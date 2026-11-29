#!/usr/bin/env bash
set -euo pipefail
cd /opt/xroom

sudo -u xroom git pull origin master
sudo -u xroom uv sync
sudo -u xroom .venv/bin/python manage.py migrate
sudo -u xroom .venv/bin/python manage.py collectstatic --noinput
systemctl restart xroom
