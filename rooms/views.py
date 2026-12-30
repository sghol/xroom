# rooms/views.py
import json
from datetime import timedelta

from django.conf import settings
from django.http import JsonResponse
from django.shortcuts import render, get_object_or_404
from django.utils import timezone
from django.views.decorators.http import require_POST, require_http_methods

from rooms.models import Room, Recording
from members.models import Member, ChatMessage


def home(request):
    print("home")
    return render(request, "index.html")


def home(request):
    return render(request, "index.html")


def _operator_member(request, room):
    """Return the Member if request is an operator of this room, else None."""
    me = Member.objects.filter(
        id=request.session.get("member_id"),
        status=Member.Status.ACTIVE,
    ).first()
    if not me or not room.members.filter(id=me.id).exists():
        return None
    if me.role != Member.Role.OPERATOR:
        return None
    return me

def reset_room_session(room):
    """Reset room session state: clear shared file, chat, timer, etc."""
    room.current_file = None
    room.public_chat = False
    room.hide_users = False
    room.timer_started_at = None
    room.save(update_fields=["current_file", "public_chat", "hide_users", "timer_started_at"])
    ChatMessage.objects.filter(room=room).delete()

# helper to close room 
def auto_close_if_expired(room):
    """Reset room session state if timer exceeded XROOM_AUTO_CLOSE_HOURS."""
    hours = getattr(settings, "XROOM_AUTO_CLOSE_HOURS", None)
    if not hours or not room.timer_started_at:
        return False

    cutoff = timezone.now() - timedelta(hours=hours)
    if room.timer_started_at >= cutoff:
        return False

    reset_room_session(room)  # Use the new helper
    return True

@require_POST
def room_close(request, slug):
    """Operator-only: stop every shared thing and wipe chat history."""
    room = get_object_or_404(Room, slug=slug)

    me = _operator_member(request, room)
    if not me:
        return JsonResponse({"error": "forbidden"}, status=403)

    # 1. stop presenting any file
    if room.current_file_id:
        room.current_file = None

    # 2. reset public chat to the private default
    room.public_chat = False
    room.hide_users = False
    room.timer_started_at = None

    room.save(update_fields=["current_file", "public_chat", "hide_users", "timer_started_at"])

    # 3. wipe chat history (pins go with it — same rows)
    ChatMessage.objects.filter(room=room).delete()

    return JsonResponse({"ok": True})


@require_POST
def room_hide_users(request, slug):
    """Operator-only: participants no longer see each other in the users list."""
    room = get_object_or_404(Room, slug=slug)
    me = _operator_member(request, room)
    if not me:
        return JsonResponse({"error": "forbidden"}, status=403)
    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({"error": "bad json"}, status=400)
    room.hide_users = bool(data.get("hidden", False))
    room.save(update_fields=["hide_users"])
    return JsonResponse({"ok": True, "hidden": room.hide_users})

@require_http_methods(["GET", "POST"])
def room_timer(request, group):
    room = get_object_or_404(Room, slug=group)
    if request.method == "POST":
        if not _operator_member(request, room):
            return JsonResponse({"error": "forbidden"}, status=403)
        if room.timer_started_at is None:
            room.timer_started_at = timezone.now()
            room.save(update_fields=["timer_started_at"])

    ts = room.timer_started_at
    return JsonResponse({"start": int(ts.timestamp() * 1000) if ts else None})
