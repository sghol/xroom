
"""Publish indexed WebM downloads without encoding video or audio."""
import json
import os
import re
import subprocess
import time
from pathlib import Path

from django.core.management.base import BaseCommand
from django.db import close_old_connections, transaction
from rooms.models import Recording, RecordingSession
from rooms.webm import S, committed_file, expire, locked, root


def render(source, target):
    subprocess.run([
        'ffmpeg', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file',
        '-f', 'matroska', '-i', str(source), '-map', '0:v:0', '-map', '0:a:0',
        '-map_metadata', '-1', '-c', 'copy', '-f', 'webm', str(target),
    ], check=True, timeout=3600)
    # Check both tracks actually have packets, not just stream headers.
    probe = subprocess.check_output([
        'ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-read_intervals', '%+10',
        '-count_packets', '-show_entries', 'stream=codec_type,codec_name,nb_read_packets:format=duration',
        '-of', 'json', str(target),
    ], timeout=60)
    info = json.loads(probe)
    tracks = {t['codec_type']: t['codec_name'] for t in info['streams']
              if int(t.get('nb_read_packets', 0)) > 0}
    if (tracks.get('video') not in ('vp8', 'vp9') or tracks.get('audio') != 'opus'
            or not float(info['format']['duration']) > 0):
        raise ValueError('Missing WebM audio, video or duration')


def sessions(state):
    return RecordingSession.objects.filter(state=state, raw_dir__startswith='webm:',
        work_dir__startswith=str(root()) + os.sep, recording__isnull=True).order_by('pk')


def publish(session):
    folder = Path(session.work_dir)
    if folder.parent != root() or not re.fullmatch(fr'{session.pk}-[0-9a-f]{{32}}', folder.name):
        raise ValueError('Unexpected working directory')
    source, _, _ = committed_file(session)
    rec = Recording(room_id=session.room_id)
    field = Recording._meta.get_field('file')
    # Deterministic name allows a restart after rename but before DB commit.
    name = f'recordings/{session.started_at:%Y/%m}/{session.room.slug[:32]}-{folder.name}.webm'
    target = Path(field.storage.path(name))
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix('.tmp')
    try:
        render(source, temp)
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)
    with locked(), transaction.atomic():
        current = sessions(S.FINALIZING).select_for_update().get(pk=session.pk)
        rec.file.name = name
        rec.save()
        current.recording = rec
        current.state = S.DONE
        current.error = ''
        current.save(update_fields=['recording', 'state', 'error'])
    source.unlink()
    folder.rmdir()


class Command(BaseCommand):
    help = 'Expire idle uploads and publish WebM recordings (single local worker)'

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true')

    def handle(self, *args, **options):
        with locked('worker'):
            self.stdout.write('WebM finalizer running')
            while True:
                close_old_connections()
                with locked(), transaction.atomic():
                    for session in sessions(S.RECORDING).select_for_update():
                        expire(session)
                session = sessions(S.FINALIZING).first()
                if not session:
                    if options['once']:
                        return
                    time.sleep(2)
                    continue
                try:
                    publish(session)
                    self.stdout.write(f'Saved WebM session {session.pk}')
                except Exception as exc:
                    self.stderr.write(f'Session {session.pk}: {exc}')
                    with locked():
                        sessions(S.FINALIZING).filter(pk=session.pk).update(state=S.FAILED, error=str(exc)[:300])
