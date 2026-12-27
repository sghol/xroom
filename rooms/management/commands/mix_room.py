# rooms/management/commands/mix_room.py
"""Finalize one operator display recording; no Galene media files are read."""
import re
import shutil
import subprocess
from pathlib import Path

from django.conf import settings
from django.core.files import File
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from rooms.models import Recording, RecordingSession

S = RecordingSession.State


def render(folder, count):
    # MediaRecorder timeslices share a WebM header. Feed the exact bytes in
    # sequence to one decoder, rather than decoding each slice independently.
    target = folder / 'result.mp4'
    args = [
        'ffmpeg', '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',

        '-protocol_whitelist', 'pipe',
        '-f', 'matroska', '-i', 'pipe:0',

        '-map', '0:v:0',
        '-map', '0:a:0',
        '-map_metadata', '-1',

        # Video optimization
        '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '24',
        '-pix_fmt', 'yuv420p',
        '-fps_mode', 'vfr',

        # Audio optimization for meetings
        '-c:a', 'aac',
        '-b:a', '64k',
        '-ac', '1',

        # MP4 optimization
        '-movflags', '+faststart',

        str(target),
    ]
    with subprocess.Popen(args, stdin=subprocess.PIPE) as process:
        with process.stdin as pipe:
            for index in range(count):
                with (folder / f'{index:08d}.part').open('rb') as part:
                    shutil.copyfileobj(part, pipe)
        if process.wait() or not target.stat().st_size:
            raise CommandError('FFmpeg failed to finalize the display recording')
    return target


class Command(BaseCommand):
    help = 'Convert ordered display and microphone chunks to a single MP4'

    def add_arguments(self, parser):
        parser.add_argument('--session', type=int, required=True)

    def handle(self, *args, **options):
        sess = RecordingSession.objects.get(pk=options['session'])
        if sess.state != S.FINALIZING or sess.recording_id:
            raise CommandError('Session is not awaiting finalization')
        folder = Path(sess.work_dir)
        root = Path(settings.XROOM_MIX_WORK_DIR) / 'display'
        if folder.parent != root or not re.fullmatch(fr'{sess.pk}-[0-9a-f]{{32}}', folder.name):
            raise CommandError('Not a browser display recording')
        try:
            target = render(folder, sess.windows_done)
            with transaction.atomic():
                current = RecordingSession.objects.select_for_update().get(pk=sess.pk)
                if current.state != S.FINALIZING or current.recording_id:
                    return
                recording = Recording(room_id=current.room_id)
                with target.open('rb') as source:
                    recording.file.save(f'{current.room.slug}-{current.pk}.mp4', File(source), save=False)
                recording.save()
                current.recording = recording
                current.state = S.DONE
                current.error = ''
                current.save(update_fields=['recording', 'state', 'error'])
        except Exception as exc:
            RecordingSession.objects.filter(pk=sess.pk, state=S.FINALIZING).update(
                state=S.FAILED, error=str(exc)[:300]
            )
            raise
        shutil.rmtree(folder, ignore_errors=True)
        self.stdout.write(f'Saved {recording.file.name}')
