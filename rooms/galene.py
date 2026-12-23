# rooms/galene.py
import requests
from django.conf import settings


def sync_room_to_galene(room):
    """
    Push room-level configuration from Django into Galene's group definition
    using Galene's administrative API.

    Raises requests.HTTPError if Galene rejects the update.
    """
    base = settings.GALENE_API_URL.rstrip("/")
    url = f"{base}/galene-api/v0/.groups/{room.slug}/"
    auth = (settings.GALENE_ADMIN_USER, settings.GALENE_ADMIN_PASSWORD)
    verify = getattr(settings, "GALENE_VERIFY_TLS", True)

    # 1. Read the current definition (also gives us the ETag)
    r = requests.get(url, auth=auth, verify=verify, timeout=10)
    r.raise_for_status()
    etag = r.headers.get("ETag")

    # 2. Modify only the fields Django owns
    data = r.json()
    data["allow-recording"] = bool(room.allow_recording)

    # 3. Write it back, guarded by the ETag
    headers = {}
    if etag:
        headers["If-Match"] = etag

    r = requests.put(
        url,
        json=data,
        auth=auth,
        verify=verify,
        headers=headers,
        timeout=10,
    )
    r.raise_for_status()
