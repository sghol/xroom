# rooms/signals.py

import requests
from django.db.models.signals import post_save
from django.dispatch import receiver
from django.conf import settings
from .models import Room
import base64


def get_galene_api_auth():
    """Helper to get Basic Auth credentials from settings."""
    return (settings.GALENE_ADMIN_USER, settings.GALENE_ADMIN_PASSWORD)


def add_auth_keys_to_group(group_name):
    url = f"{settings.GALENE_API_URL}/galene-api/v0/.groups/{group_name}/.keys"
    headers = {"Content-Type": "application/jwk-set+json"}
    raw_key_bytes = bytes.fromhex(settings.GALENE_JWT_SECRET)
    key_b64 = base64.urlsafe_b64encode(raw_key_bytes).rstrip(b"=").decode("ascii")
    payload = {
        "keys": [
            {
                "alg": "HS256",
                "k": key_b64,
                "key_ops": ["sign", "verify"],
                "kty": "oct",
            }
        ]
    }
    requests.put(
        url,
        json=payload,
        headers=headers,
        auth=get_galene_api_auth(),
        timeout=5,
        verify=settings.GALENE_VERIFY_TLS,
    ).raise_for_status()


@receiver(post_save, sender=Room)
def create_galene_group(sender, instance, created, **kwargs):
    if not created:
        return

    group_name = instance.slug  # see note below — use slug, not name
    url = f"{settings.GALENE_API_URL}/galene-api/v0/.groups/{group_name}/"
    headers = {
        "Content-Type": "application/json",
        "If-None-Match": "*",
    }
    payload = {
        "public": True,
        "allow-recording": instance.allow_recording,
    }
    try:
        requests.put(
            url,
            json=payload,
            headers=headers,
            auth=get_galene_api_auth(),
            timeout=5,
            verify=settings.GALENE_VERIFY_TLS,
        ).raise_for_status()
        add_auth_keys_to_group(group_name)

        group_link = f"{settings.BASE_URL}/ch/{group_name}/"
        print(f"[Galene] Group created: {group_link}")
    except requests.exceptions.RequestException as e:
        print(f"Failed to create Galene group: {e}")
