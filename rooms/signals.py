# rooms/signals.py
import requests
from django.db.models.signals import post_save
from django.dispatch import receiver
from django.conf import settings
from .models import Room


def add_auth_keys_to_group(group_name):
    url = f"{settings.GALENE_API_URL}/galene-api/v0/.groups/{group_name}/.keys"
    headers = {"Content-Type": "application/jwk-set+json"}
    payload = {
        "keys": [
            {
                "alg": "HS256",
                "k": settings.GALENE_JWT_SECRET,
                "key_ops": ["sign", "verify"],
                "kty": "oct",
            }
        ]
    }
    requests.put(url, json=payload, headers=headers, timeout=5)


@receiver(post_save, sender=Room)
def create_galene_group(sender, instance, created, **kwargs):
    if created:
        # The admin API endpoint to create a group
        url = f"{settings.GALENE_API_URL}/galene-api/v0/.groups/{instance.name}/"
        headers = {
            "Content-Type": "application/json",
            "If-None-Match": "*",  # Prevents overwriting an existing group
        }
        # Minimal group definition; authKeys will be added next
        payload = {
            "public": True,
            "allow-recording": False,
        }
        try:
            requests.put(url, json=payload, headers=headers, timeout=5)
            # Now, add the authKeys to this group (Step 5b below)
            add_auth_keys_to_group(instance.name)
        except requests.exceptions.RequestException as e:
            # Log the error; the room was created in Django but not in Galene
            print(f"Failed to create Galene group: {e}")
