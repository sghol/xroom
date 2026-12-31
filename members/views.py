# members/views.py
import uuid, json, re, os, time
from rooms.webm import append_upload, expire, locked, root as _capture_root
from pathlib import Path
from datetime import timedelta
from django.db import transaction
from django.shortcuts import render, redirect, get_object_or_404
from django.conf import settings
from django.contrib import messages
from django.utils import timezone
from django.views.decorators.http import require_POST
from django.db.models import Q
from django.http import JsonResponse

from rooms.models import (
    Room,
    Recording,
    RoomFile,
    ALLOWED_ROOM_FILE_EXTS,
    RecordingSession,
)
from .models import Member
from .galene_utils import generate_galene_token, generate_guest_token
from .forms import LoginForm
from .models import ChatMessage
from .models import IPBan, RoomPresence


# Add this helper function anywhere in the file (e.g., near the top)
def _load_room_icons():
    """Reads SVG files from templates/icons/ and returns a clean dictionary."""
    icons_dir = Path(settings.BASE_DIR) / "templates" / "icons"
    # The exact names of the files we need in room.js (without .svg)
    icon_names = [
        "user",
        "menu",
        "cam-on",
        "mic-on",
        "preview",
        "present",
        "delete",
        "download",
        "play",
        "link",
        "expand",
        "collapse",
        "compress",
        "stop-present",
        "pencil",
        "undo",
        "chevron-left",
        "chevron-right",
        "minus",
        "plus",
        "kick",
        # dropdown menu items
        "leave",
        "hand",
        "upload",
        "folder",
        "record",
        "stop",
        "power",
        "ban",
        "pin",
        "chat",
        "film",
        "users",
    ]
    icons = {}
    for name in icon_names:
        file_path = icons_dir / f"{name}.svg"
        if file_path.exists():
            # .strip() removes trailing newlines to keep the JSON payload clean
            icons[name] = file_path.read_text(encoding="utf-8").strip()
    return icons


# leave room and kickout
def room_logout(request, slug):
    request.session.flush()  # deletes the session on the server too
    return redirect("login", slug=slug)


def login(request, slug):
    room = get_object_or_404(Room, slug=slug)

    # 2. Block access if the room is INACTIVE (permanently disabled)
    if room.status == Room.Status.INACTIVE:
        messages.error(request, "این اتاق غیرفعال است و امکان ورود وجود ندارد.")
        return render(request, "login.html", {"room": room, "form": LoginForm()})

    # --- Auto-close check (resets timer/chat if expired) ---
    from rooms.views import auto_close_if_expired
    auto_close_if_expired(room)

    # check for ip ban before login
    if active_ip_ban(request, room):
        request.session.flush()
        messages.error(request, "خطا: مسدود شده اید")
        return render(request, "login.html", {"room": room, "form": LoginForm()})

    member_id = request.session.get("member_id")
    logged_in_member = None
    if member_id:
        try:
            logged_in_member = Member.objects.get(
                id=member_id, status=Member.Status.ACTIVE
            )
            if (
                logged_in_member.expires_at
                and logged_in_member.expires_at < timezone.now()
            ):
                logged_in_member = None
        except Member.DoesNotExist:
            logged_in_member = None

    if logged_in_member and room.members.filter(id=logged_in_member.id).exists():
        # Reactivate room if an operator is logging in
        if logged_in_member.role == Member.Role.OPERATOR and room.status == Room.Status.CLOSED:
            room.status = Room.Status.ACTIVE
            room.save(update_fields=["status"])
        return redirect(
            "room_session", slug=room.slug
        )  # ← cleaned (removed dead token lines)

    if request.method == "POST":
        form = LoginForm(request.POST)
        if form.is_valid():
            username = form.cleaned_data["username"]
            password = form.cleaned_data["password"]

            member = Member.objects.filter(
                username=username, password=password, status=Member.Status.ACTIVE
            ).first()

            if not member:
                messages.error(request, "نام کاربری یا رمز عبور اشتباه است.")
            elif member.expires_at and member.expires_at < timezone.now():
                messages.error(request, "حساب کاربری شما منقضی شده است.")
            elif not room.members.filter(id=member.id).exists():
                messages.error(request, "شما عضو این اتاق نیستید.")
            else:
                # Reactivate room if an operator is logging in
                if member.role == Member.Role.OPERATOR and room.status == Room.Status.CLOSED:
                    room.status = Room.Status.ACTIVE
                    room.save(update_fields=["status"])

                request.session["member_id"] = member.id
                return redirect(
                    "room_session", slug=room.slug
                )  # ← THE ONLY REAL CHANGE
    else:
        form = LoginForm()

    return render(request, "login.html", {"room": room, "form": form})


@require_POST
def guest_join(request, slug):
    room = Room.objects.filter(slug=slug, allow_guests=True).first()
    if not room:
        return redirect("login", slug=slug)

    # check for ip ban
    if active_ip_ban(request, room):
        messages.error(request, "خطا: مسدود شده اید")
        return redirect("login", slug=slug)

    name = request.POST.get("name", "").strip()[:30] or "مهمان"
    request.session.cycle_key()
    request.session["guest"] = {"id": uuid.uuid4().hex, "name": name, "room": slug}
    return redirect("room_session", slug=slug)


def galene_ws_url():
    base = settings.GALENE_PUBLIC_URL.rstrip("/")
    return base.replace("https://", "wss://", 1).replace("http://", "ws://", 1) + "/ws"


def room_session(request, slug):
    room = Room.objects.filter(slug=slug).first()
    if not room:
        return redirect("login", slug=slug)

    # --- Auto-close check (catches users already inside when deadline hits) ---
    from rooms.views import auto_close_if_expired
    auto_close_if_expired(room)

    # check for ip ban
    if active_ip_ban(request, room):
        request.session.flush()
        messages.error(request, "خطا: مسدود")
        return redirect("login", slug=slug)

    member = Member.objects.filter(id=request.session.get("member_id")).first()
    guest = request.session.get("guest")

    display_name = "unknown"

    if member and room.members.filter(id=member.id).exists():
        # Reactivate room if an operator enters the session
        if member.role == Member.Role.OPERATOR and room.status == Room.Status.CLOSED:
            room.status = Room.Status.ACTIVE
            room.save(update_fields=["status"])
            
        token = generate_galene_token(member, room.slug)
        display_name = member.display_name
        user_key = f"m{member.id}"
        presence_member = member
        token = generate_galene_token(member, room.slug)
        display_name = member.display_name
        user_key = f"m{member.id}"
        presence_member = member

    elif guest and guest.get("room") == slug and room.allow_guests:
        token = generate_guest_token(guest["id"], guest["name"], room.slug)
        display_name = guest["name"]
        user_key = f"g{guest['id'][:12]}"
        presence_member = None

    else:
        return redirect("login", slug=slug)

    # save data for ip ban
    record_presence(
        request,
        room,
        user_key,
        display_name,
        member=presence_member,
    )

    return render(
        request,
        "rooms/room.html",
        {
            "room": room,
            "group": room.slug,
            "galene_ws": galene_ws_url(),
            "token": token,
            "display_name": display_name,
            "current_file": (
                {
                    "id": room.current_file.id,
                    "name": room.current_file.name,
                    "url": room.current_file.file.url,
                    "type": room.current_file.file_type,
                }
                if room.current_file
                else None
            ),
            "icons": _load_room_icons(),
        },
    )


def chat_identity(request, room):
    """Who is this request? Always computed from the session, never from what the browser says."""
    member = Member.objects.filter(id=request.session.get("member_id")).first()
    guest = request.session.get("guest")
    if member and room.members.filter(id=member.id).exists():
        return {
            "key": f"m{member.id}",
            "name": member.display_name,
            "presenter": member.role in (Member.Role.OPERATOR, Member.Role.PRESENTER),
        }
    if guest and guest["room"] == room.slug and room.allow_guests:
        return {
            "key": f"g{guest['id'][:12]}",
            "name": guest["name"],
            "presenter": False,
        }
    return None


@require_POST
def chat_send(request, slug):
    room = get_object_or_404(Room, slug=slug)
    me = chat_identity(request, room)
    if not me:
        return JsonResponse({"error": "forbidden"}, status=403)
    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({"error": "bad json"}, status=400)

    text = str(data.get("text", "")).strip()[:500]
    if not text:
        return JsonResponse({"error": "empty"}, status=400)

    if me["presenter"]:
        to_key = str(data.get("to_key", ""))
        to_name = str(data.get("to_name", ""))[:100]
        if to_key and not re.fullmatch(r"[mg][0-9a-f]{1,12}", to_key):
            return JsonResponse({"error": "bad recipient"}, status=400)
    else:
        if room.public_chat:
            to_key, to_name = "", ""
        else:
            to_key, to_name = "presenters", ""

    msg = ChatMessage.objects.create(
        room=room,
        sender_key=me["key"],
        sender_name=me["name"],
        sender_is_presenter=me["presenter"],
        to_key=to_key,
        to_name=to_name,
        text=text,
    )
    return JsonResponse({"id": msg.id})


def chat_history(request, slug):
    room = get_object_or_404(Room, slug=slug)
    me = chat_identity(request, room)
    if not me:
        return JsonResponse({"error": "forbidden"}, status=403)

    qs = ChatMessage.objects.filter(room=room)
    if not me["presenter"]:
        qs = qs.filter(Q(sender_key=me["key"]) | Q(to_key=me["key"]) | Q(to_key=""))

    recent = list(qs.order_by("-id")[:200])[::-1]
    recent_ids = {r.id for r in recent}

    pinned_extra = (
        ChatMessage.objects.filter(room=room, is_pinned=True)
        .exclude(id__in=recent_ids)
        .order_by("id")
    )

    rows = sorted(recent + list(pinned_extra), key=lambda r: r.id)

    return JsonResponse(
        {
            "public_chat": room.public_chat,
            "hide_users": room.hide_users,
            "messages": [
                {
                    "id": r.id,
                    "name": r.sender_name,
                    "text": r.text,
                    "time": r.created_at.isoformat(),
                    "mine": r.sender_key == me["key"],
                    "priv": r.to_key != "",
                    "to_name": r.to_name
                    or ("مدرس" if r.to_key == "presenters" else ""),
                    "pinned": r.is_pinned,
                }
                for r in rows
            ],
        }
    )


def _recording_operator(request, room):
    member = _presenter_member(request, room)
    if not member or member.role != Member.Role.OPERATOR:
        return None
    if member.expires_at and member.expires_at <= timezone.now():
        return None
    return member


def _capture_session(request, room, member):
    return get_object_or_404(
        RecordingSession.objects.select_for_update(),
        room=room,
        started_by=member,
        pk=(
            request.POST.get("session_id", "")
            if request.POST.get("session_id", "").isdigit()
            else 0
        ),
        work_dir__startswith=str(_capture_root()) + os.sep,
    )


@require_POST
def recording_upload(request, group):
    room = get_object_or_404(Room, slug=group, status=Room.Status.ACTIVE)
    member = _recording_operator(request, room)
    if not room.allow_recording or not member:
        return JsonResponse({"error": "forbidden"}, status=403)
    part = request.FILES.get("file")
    index = request.POST.get("index", "")
    if (
        not part
        or not 0 < part.size <= 900000
        or not re.fullmatch(r"[0-9]{1,8}", index)
    ):
        return JsonResponse({"error": "invalid part"}, status=400)
    index = int(index)
    payload = part.read()
    with locked(), transaction.atomic():
        sess = _capture_session(request, room, member)
        if (
            sess.state != S.RECORDING
            or expire(sess)
            or not append_upload(sess, index, payload)
        ):
            return JsonResponse({"error": "closed or out of sequence"}, status=409)
    return JsonResponse(_session_json(sess))


def client_ip(request):
    """
    Only trust X-Forwarded-For if the request came from your own proxy.
    Otherwise clients can spoof it.
    """
    remote = request.META.get("REMOTE_ADDR")
    trusted = getattr(settings, "TRUSTED_PROXIES", set())

    if remote in trusted:
        xff = request.META.get("HTTP_X_FORWARDED_FOR", "")
        if xff:
            return xff.split(",")[0].strip()

    return remote


def active_ip_ban(request, room=None):
    ip = client_ip(request)
    if not ip:
        return None

    now = timezone.now()

    scope = Q(room__isnull=True)  # platform-wide ban
    if room is not None:
        scope |= Q(room=room)  # or this room only

    return (
        IPBan.objects.filter(
            scope,
            ip=ip,
        )
        .filter(Q(expires_at__isnull=True) | Q(expires_at__gt=now))
        .first()
    )


def record_presence(request, room, user_key, name, member=None):
    ip = client_ip(request)
    if not ip:
        return

    RoomPresence.objects.update_or_create(
        room=room,
        user_key=user_key,
        defaults={
            "ip": ip,
            "name": name,
            "member": member,
        },
    )


# Ban Flow:
# Operator clicks ban.
# Django creates IPBan for that user’s last-seen IP.
# Operator sends Galene kick.︃
# Target gets kicked,︍︇ redirects to /logout/,︋ session flushed.︄
# Target tries to enter again → active_ip_ban blocks them.


@require_POST
def room_ban(request, slug):
    room = get_object_or_404(Room, slug=slug)

    me = Member.objects.filter(
        id=request.session.get("member_id"),
        status=Member.Status.ACTIVE,
    ).first()

    if (
        not me
        or not room.members.filter(id=me.id).exists()
        or me.role not in (Member.Role.OPERATOR, Member.Role.PRESENTER)
    ):
        return JsonResponse({"error": "forbidden"}, status=403)

    user_key = request.POST.get("user_key", "").strip()
    if not user_key:
        return JsonResponse({"error": "missing user_key"}, status=400)

    presence = RoomPresence.objects.filter(
        room=room,
        user_key=user_key,
    ).first()

    # Fallback: member key, e.g. m123
    if not presence and user_key.startswith("m"):
        try:
            member_id = int(user_key[1:])
            presence = RoomPresence.objects.filter(
                room=room,
                member_id=member_id,
            ).first()
        except ValueError:
            pass

    # Fallback: guest key may be short or long.
    # Match gabcdef123456 against gabcdef1234567890... or vice versa.
    if not presence and user_key.startswith("g"):
        for p in RoomPresence.objects.filter(room=room, user_key__startswith="g"):
            if p.user_key.startswith(user_key) or user_key.startswith(p.user_key):
                presence = p
                break

    if not presence:
        return JsonResponse(
            {
                "error": "user presence not found",
                "received_user_key": user_key,
                "known_keys": list(
                    RoomPresence.objects.filter(room=room).values_list(
                        "user_key", flat=True
                    )
                ),
            },
            status=400,
        )

    if presence.member and presence.member.role == Member.Role.OPERATOR:
        return JsonResponse({"error": "cannot ban operator"}, status=400)

    if presence.ip == client_ip(request):
        return JsonResponse({"error": "cannot ban your own IP"}, status=400)

    IPBan.objects.update_or_create(
        ip=presence.ip,
        room=room,
        defaults={
            "created_by": me,
            "expires_at": None,
            "reason": request.POST.get("reason", "")[:255],
        },
    )

    return JsonResponse({"ok": True})


@require_POST
def chat_delete(request, slug, pk):
    room = get_object_or_404(Room, slug=slug)
    me = chat_identity(request, room)
    if not me or not me["presenter"]:
        return JsonResponse({"error": "forbidden"}, status=403)

    msg = ChatMessage.objects.filter(id=pk, room=room).first()
    if not msg:
        return JsonResponse({"error": "not found"}, status=404)

    msg.delete()
    return JsonResponse({"ok": True})


@require_POST
def chat_toggle_pin(request, slug, pk):
    room = get_object_or_404(Room, slug=slug)
    me = chat_identity(request, room)
    if not me or not me["presenter"]:
        return JsonResponse({"error": "forbidden"}, status=403)

    msg = ChatMessage.objects.filter(id=pk, room=room).first()
    if not msg:
        return JsonResponse({"error": "not found"}, status=404)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({"error": "bad json"}, status=400)

    msg.is_pinned = bool(data.get("pinned", False))
    msg.save(update_fields=["is_pinned"])

    return JsonResponse(
        {
            "ok": True,
            "pinned": msg.is_pinned,
            "id": msg.id,
            "name": msg.sender_name,
            "text": msg.text,
            "time": msg.created_at.isoformat(),
        }
    )


@require_POST
def chat_toggle_public(request, slug):
    room = get_object_or_404(Room, slug=slug)
    me = chat_identity(request, room)
    if not me or not me["presenter"]:
        return JsonResponse({"error": "forbidden"}, status=403)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({"error": "bad json"}, status=400)

    room.public_chat = bool(data.get("public", False))
    room.save(update_fields=["public_chat"])
    return JsonResponse({"ok": True, "public": room.public_chat})


def _presenter_member(request, room):
    """Return the Member if request is an op/presenter in this room, else None."""
    me = Member.objects.filter(
        id=request.session.get("member_id"),
        status=Member.Status.ACTIVE,
    ).first()
    if not me or not room.members.filter(id=me.id).exists():
        return None
    if me.role not in (Member.Role.OPERATOR, Member.Role.PRESENTER):
        return None
    return me


def file_list(request, slug):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)

    return JsonResponse(
        {
            "files": [
                {
                    "id": f.id,
                    "name": f.name,
                    "url": f.file.url,
                    "type": f.file_type,
                    "size": f.size,
                    "uploaded_at": f.uploaded_at.isoformat(),
                }
                for f in room.files.all()
            ]
        }
    )


@require_POST
def file_upload(request, slug):
    room = get_object_or_404(Room, slug=slug)
    me = _presenter_member(request, room)
    if not me:
        return JsonResponse({"error": "forbidden"}, status=403)

    f = request.FILES.get("file")
    if not f:
        return JsonResponse({"error": "no file"}, status=400)

    ext = os.path.splitext(f.name)[1].lower()
    if ext not in ALLOWED_ROOM_FILE_EXTS:  # ← imported from rooms.models
        return JsonResponse({"error": "unsupported file type"}, status=400)

    max_bytes = room.max_file_size_mb * 1024 * 1024
    if f.size > max_bytes:
        return JsonResponse(
            {
                "error": "file too large",
                "max_mb": room.max_file_size_mb,
                "size_mb": round(f.size / (1024 * 1024), 1),
            },
            status=413,
        )

    rf = RoomFile.objects.create(
        room=room,
        uploaded_by=me,
        file=f,
        # name, file_type, size all computed by RoomFile.save()
    )
    return JsonResponse(
        {
            "id": rf.id,
            "name": rf.name,
            "url": rf.file.url,
            "type": rf.file_type,
            "size": rf.size,
        }
    )


@require_POST
def file_delete(request, slug, pk):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)

    rf = RoomFile.objects.filter(id=pk, room=room).first()
    if not rf:
        return JsonResponse({"error": "not found"}, status=404)

    was_presenting = room.current_file_id == rf.id
    if was_presenting:
        room.current_file = None
        room.save(update_fields=["current_file"])

    rf.file.delete(save=False)
    rf.delete()
    return JsonResponse({"ok": True, "was_presenting": was_presenting})


@require_POST
def file_present(request, slug, pk):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)

    rf = RoomFile.objects.filter(id=pk, room=room).first()
    if not rf:
        return JsonResponse({"error": "not found"}, status=404)

    room.current_file = rf
    room.save(update_fields=["current_file"])

    return JsonResponse(
        {
            "ok": True,
            "id": rf.id,
            "name": rf.name,
            "url": rf.file.url,
            "type": rf.file_type,
        }
    )


@require_POST
def file_present_stop(request, slug):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)

    room.current_file = None
    room.save(update_fields=["current_file"])
    return JsonResponse({"ok": True})


def recording_list(request, slug):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)
    rows = []
    for r in Recording.objects.filter(room=room).order_by("-id"):
        try:
            size = r.file.size
        except OSError, ValueError:
            size = 0  # file missing on disk
        created = getattr(r, "uploaded_at", None) or getattr(r, "created_at", None)
        rows.append(
            {
                "id": r.id,
                "name": os.path.basename(r.file.name),
                "url": r.file.url,
                "size": size,
                "uploaded_at": created.isoformat() if created else None,
            }
        )
    return JsonResponse({"recordings": rows})


@require_POST
def recording_delete(request, slug, pk):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)
    rec = Recording.objects.filter(id=pk, room=room).first()
    if not rec:
        return JsonResponse({"error": "not found"}, status=404)
    rec.file.delete(save=False)
    rec.delete()
    return JsonResponse({"ok": True})


S = RecordingSession.State


def _session_json(sess):
    if not sess:
        return {"state": "idle", "now": time.time()}
    return {
        "session_id": sess.id,
        "state": sess.state,
        "started_at": sess.started_at.timestamp() if sess.started_at else None,
        "windows_done": sess.windows_done,
        "saved": bool(sess.recording_id),
        "error": sess.error,
        "now": time.time(),
    }


@require_POST
def recording_session_start(request, slug):
    room = get_object_or_404(Room, slug=slug, status=Room.Status.ACTIVE)
    me = _recording_operator(request, room)
    if not me:
        return JsonResponse(
            {"error": "forbidden", "message": "اجازه ضبط ندارید"}, status=403
        )
    if not room.allow_recording:
        return JsonResponse(
            {"error": "disabled", "message": "مجوز ضبط اتاق فعال نشده است"}, status=403
        )
    cap = getattr(settings, "XROOM_MAX_RECORDINGS", 2)
    try:
        token = uuid.UUID(request.POST.get("token", "")).hex
    except ValueError:
        return JsonResponse({"error": "invalid token"}, status=400)
    root = _capture_root()
    with locked(), transaction.atomic():
        Room.objects.select_for_update().get(pk=room.pk)
        live = (
            RecordingSession.objects.select_for_update()
            .filter(state=S.RECORDING)
            .order_by("pk")
        )
        active = 0
        for current in live:
            path = Path(current.work_dir)
            if current.state == S.RECORDING and path.parent == root:
                if expire(current):
                    continue
                if (
                    current.room_id == room.pk
                    and current.started_by_id == me.pk
                    and path.name == f"{current.pk}-{token}"
                ):
                    return JsonResponse(_session_json(current))
            if current.room_id == room.pk:
                return JsonResponse(
                    {"error": "already", "message": "ضبط این اتاق در جریان است"},
                    status=409,
                )
            active += 1
        if active >= cap:
            return JsonResponse(
                {"error": "busy", "message": "ظرفیت ضبط تکمیل است"}, status=409
            )
        sess = RecordingSession.objects.create(
            room=room, started_by=me, state=S.RECORDING
        )
        folder = root / f"{sess.pk}-{token}"
        folder.mkdir(mode=0o700, parents=True)
        sess.work_dir = str(folder)
        sess.raw_dir = "webm:0:0"
        sess.save(update_fields=["work_dir", "raw_dir"])
    return JsonResponse(_session_json(sess))


@require_POST
def recording_session_stop(request, slug):
    room = get_object_or_404(Room, slug=slug)
    member = _recording_operator(request, room)
    if not member:
        return JsonResponse({"error": "forbidden"}, status=403)
    with locked(), transaction.atomic():
        sess = _capture_session(request, room, member)
        if sess.state != S.RECORDING:
            return JsonResponse(
                _session_json(sess), status=409 if sess.state == S.FAILED else 200
            )
        sess.ended_at = timezone.now()
        if sess.windows_done and request.POST.get("count") != str(sess.windows_done):
            # A lost acknowledgement must not discard the committed prefix.
            return JsonResponse({"error": "count mismatch"}, status=409)
        if not sess.windows_done:
            sess.state = S.FAILED
            sess.error = "Incomplete or empty display upload"
            sess.save(update_fields=["state", "ended_at", "error"])
            return JsonResponse(_session_json(sess), status=409)
        sess.state = S.FINALIZING
        sess.save(update_fields=["state", "ended_at"])
    return JsonResponse(_session_json(sess))


def recording_session_status(request, slug):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)
    return JsonResponse(
        _session_json(
            RecordingSession.objects.filter(room=room).order_by("-pk").first()
        )
    )
