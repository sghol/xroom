
# members/galene_utils.py
import time
import jwt  # PyJWT
from django.conf import settings

from .galene_permissions import get_galene_permissions


def generate_galene_token(member, group):
    now = int(time.time())
    base = settings.GALENE_PUBLIC_URL.rstrip("/")
    payload = {
        "sub": str(member.display_name),
        "aud": f"{base}/group/{group}/",
        "iat": now,
        "exp": now + 60 * 60 * 4,
        "permissions": get_galene_permissions(member.role),
    }
    key = bytes.fromhex(settings.GALENE_JWT_SECRET)   # the fix
    return jwt.encode(payload, key, algorithm="HS256")

def generate_guest_token(guest_id, name, group):
    now = int(time.time())
    base = settings.GALENE_PUBLIC_URL.rstrip("/")
    payload = {
        "sub": f"{name}-{guest_id[:6]}",   # becomes the Galene username
        "aud": f"{base}/group/{group}/",
        "iat": now,
        "exp": now + 60 * 60 * 4,
        "permissions": ["message"],        # never present/op
    }
    key = bytes.fromhex(settings.GALENE_JWT_SECRET)
    return jwt.encode(payload, key, algorithm="HS256")
