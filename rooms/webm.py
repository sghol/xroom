
"""Single-host incremental browser uploads. Caller holds locked() through DB commit."""
import os
import time
from contextlib import contextmanager
from pathlib import Path

from django.conf import settings
from django.utils import timezone
from rooms.models import RecordingSession

S = RecordingSession.State


def root():
    return Path(settings.XROOM_MIX_WORK_DIR) / 'webm'


@contextmanager
def locked(name='uploads'):
    # SQLite select_for_update is a no-op. Serialize short mutations across
    # processes too. The worker uses a separate lock during stream copy.
    root().mkdir(mode=0o700, parents=True, exist_ok=True)
    with (root() / (name + '.lock')).open('a+b') as handle:
        if os.name == 'nt':
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | (fcntl.LOCK_NB if name == 'worker' else 0))
        yield


def expire(session):
    path = Path(session.work_dir) / 'input.webm'
    stamp = path.stat().st_mtime if path.exists() else session.started_at.timestamp()
    if time.time() - stamp < getattr(settings, 'XROOM_RECORDING_TIMEOUT', 120):
        return False
    session.ended_at = timezone.now()
    session.state = S.FINALIZING if session.windows_done else S.FAILED
    session.error = '' if session.windows_done else 'No video received'
    session.save(update_fields=['state', 'ended_at', 'error'])
    return True


def committed_file(session):
    # Browser sessions don't use Galene's raw_dir. Store the durable byte
    # cursor and last request size there in the same DB commit as the index.
    kind, offset, size = session.raw_dir.split(':')
    end, last = int(offset), int(size)
    if kind != 'webm' or not 0 <= last <= end:
        raise ValueError('Invalid WebM cursor')
    path = Path(session.work_dir) / 'input.webm'
    if not end:
        path.touch(exist_ok=True)
    actual = path.stat().st_size
    if actual < end:
        raise IOError('Committed WebM bytes missing')
    if actual > end:
        # A process died or its DB commit failed after writing a suffix.
        with path.open('r+b') as f:
            f.truncate(end)
    return path, end, last


def append_upload(session, index, payload):
    count = session.windows_done
    if index > count or index < count - 1:
        return False
    path, end, last = committed_file(session)
    with path.open('r+b') as f:
        if index < count:
            # Browser waits for each acknowledgement before sending the next.
            f.seek(end - last)
            return len(payload) == last and f.read(last) == payload
        f.seek(end)
        f.write(payload)
        f.flush()
        os.fsync(f.fileno())
    session.raw_dir = f'webm:{end + len(payload)}:{len(payload)}'
    session.windows_done += 1
    session.save(update_fields=['raw_dir', 'windows_done'])
    return True
