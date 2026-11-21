# user and ownership
# no home create problem with uv to eleminate the problem 
# either create as normal user or search before doing anything
useradd --system --no-create-home --shell /usr/sbin/nologin xroom
chown -R xroom:xroom /opt/xroom

# project directory
mkdir -p /opt/xroom

# install uv
curl -LsSf https://astral.sh/uv/install.sh | sh

# upload project to the server
rsync -avz --delete \
  --exclude '.venv/' --exclude '.git/' --exclude '__pycache__/' \
  --exclude 'db.sqlite3' --exclude 'staticfiles/' \
  ./ 'ssh -p 9011' root@87.107.105.113:/opt/xroom/


# project build process
.venv/bin/python manage.py migrate
.venv/bin/python manage.py collectstatic --noinput
.venv/bin/python manage.py createsuperuser

# project service reset commands
systemctl daemon-reload
systemctl enable --now xroom



