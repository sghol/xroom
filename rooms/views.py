# rooms/views.py
import json
from django.shortcuts import render, get_object_or_404
from django.views.decorators.http import require_POST
from django.http import JsonResponse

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

    room.save(update_fields=["current_file", "public_chat", "hide_users"])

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
