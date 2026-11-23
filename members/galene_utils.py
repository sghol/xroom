# members/galene_utils.py
import jwt
from datetime import datetime, timezone, timedelta
from django.conf import settings
from .galene_permissions import get_galene_permissions
from members.models import Member

def generate_galene_token(member: Member, room_name: str) -> str:
    """
    Generate a short-lived JWT for a specific room.
    """
    now = datetime.now(tz=timezone.utc)
    payload = {
        "sub": member.username,
        "aud": f"/group/{room_name}/",  # Audience is the room path
        "permissions": get_galene_permissions(member.role),
        "iat": now,
        "exp": now + timedelta(seconds=30), # Token valid for 30 seconds
    }
    # The key must be exactly 32 bytes (as hex, it's 64 chars)
    secret = bytes.fromhex(settings.GALENE_JWT_SECRET)
    return jwt.encode(payload, secret, algorithm="HS256")
