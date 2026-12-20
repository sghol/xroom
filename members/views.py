# members/views.py
import uuid, json, re, os, sys, time, subprocess, threading
from pathlib import Path
from datetime import timedelta
from django.db import IntegrityError, transaction
from django.shortcuts import render, redirect, get_object_or_404
from django.conf import settings
from django.contrib import messages
from django.utils import timezone
from django.views.decorators.http import require_POST
from django.db.models import Q
from django.http import JsonResponse

from rooms.models import Room, Recording, RecordingJob, RoomFile, ALLOWED_ROOM_FILE_EXTS
from .models import Member
from .galene_utils import generate_galene_token, generate_guest_token
from .forms import LoginForm
from .models import ChatMessage
from .models import IPBan, RoomPresence


# leave room and kickout
def room_logout(request, slug):
    request.session.flush()  # deletes the session on the server too
    return redirect("login", slug=slug)


def login(request, slug):
    room = get_object_or_404(Room, slug=slug, status=Room.Status.ACTIVE)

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

    # check for ip ban
    if active_ip_ban(request, room):
        request.session.flush()
        messages.error(request, "خطا: مسدود")
        return redirect("login", slug=slug)

    member = Member.objects.filter(id=request.session.get("member_id")).first()
    guest = request.session.get("guest")

    display_name = "unknown"

    if member and room.members.filter(id=member.id).exists():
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


@require_POST
def recording_upload(request, group):
    room = Room.objects.filter(slug=group, status=Room.Status.ACTIVE).first()
    if not room:
        return JsonResponse({"error": "room not found"}, status=404)
    if not room.allow_recording:
        return JsonResponse({"error": "recording disabled"}, status=403)

    member_id = request.session.get("member_id")
    member = (
        Member.objects.filter(id=member_id, status=Member.Status.ACTIVE).first()
        if member_id
        else None
    )
    if not member:
        return JsonResponse({"error": "not authenticated"}, status=401)
    if not room.members.filter(id=member.id).exists():
        return JsonResponse({"error": "not a member of this room"}, status=403)
    if member.role not in (Member.Role.OPERATOR, Member.Role.PRESENTER):
        return JsonResponse({"error": "insufficient role"}, status=403)

    f = request.FILES.get("file")
    if not f:
        return JsonResponse({"error": "no file"}, status=400)
    ext = os.path.splitext(f.name)[1].lower()
    if ext not in {".webm", ".mkv", ".mp4"}:
        return JsonResponse({"error": "unsupported file type"}, status=400)

    folder = os.path.join(settings.MEDIA_ROOT, "recordings", room.slug)
    os.makedirs(folder, exist_ok=True)
    safe_name = f"{timezone.now():%Y%m%d-%H%M%S}-{os.path.basename(f.name)}"
    with open(os.path.join(folder, safe_name), "wb") as out:
        for chunk in f.chunks():
            out.write(chunk)

    return JsonResponse({"ok": True, "name": safe_name})


@require_POST
def recording_upload(request, group):
    room = Room.objects.filter(slug=group, status=Room.Status.ACTIVE).first()
    if not room:
        return JsonResponse({"error": "room not found"}, status=404)
    if not room.allow_recording:
        return JsonResponse({"error": "recording disabled"}, status=403)

    member_id = request.session.get("member_id")
    member = (
        Member.objects.filter(id=member_id, status=Member.Status.ACTIVE).first()
        if member_id
        else None
    )
    if not member:
        return JsonResponse({"error": "not authenticated"}, status=401)
    if not room.members.filter(id=member.id).exists():
        return JsonResponse({"error": "not a member of this room"}, status=403)
    if member.role not in (Member.Role.OPERATOR, Member.Role.PRESENTER):
        return JsonResponse({"error": "insufficient role"}, status=403)

    f = request.FILES.get("file")
    if not f:
        return JsonResponse({"error": "no file"}, status=400)
    ext = os.path.splitext(f.name)[1].lower()
    if ext not in {".webm", ".mkv", ".mp4"}:
        return JsonResponse({"error": "unsupported file type"}, status=400)

    # --- NEW: Save via Model ---
    recording = Recording(room=room, file=f)
    recording.save()

    # Generate the full download URL
    download_url = request.build_absolute_uri(recording.file.url)

    return JsonResponse({"ok": True, "name": recording.file.name, "url": download_url})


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


# ---- add to members/views.py ----

# 1) extend the imports at the top of the file:
#    import uuid, json, re, os, sys, time, subprocess, threading
#    from pathlib import Path
#    from datetime import timedelta
#    from django.db import IntegrityError, transaction
#    from rooms.models import Room, Recording, RoomFile, RecordingJob, ALLOWED_ROOM_FILE_EXTS

# 2) paste everything below at the end of the file:

LIVE_STATES = (
    RecordingJob.State.STARTING,
    RecordingJob.State.RECORDING,
    RecordingJob.State.STOPPING,
)


def _reap_dead_jobs():
    """A bot that stopped sending heartbeats is dead: free the room."""
    now = timezone.now()
    S = RecordingJob.State
    dead = (
        Q(state=S.STARTING, last_seen__lt=now - timedelta(seconds=120))
        | Q(state=S.RECORDING, last_seen__lt=now - timedelta(seconds=45))
        | Q(state=S.STOPPING, last_seen__lt=now - timedelta(seconds=180))
    )
    RecordingJob.objects.filter(dead).update(
        state=S.FAILED, error="bot stopped unexpectedly", ended_at=now
    )


def _job_json(job):
    if not job:
        return {"state": "idle", "now": time.time()}
    return {
        "job_id": job.id,
        "state": job.state,
        "started_at": job.started_at.timestamp() if job.started_at else None,
        "saved": bool(job.recording_id),
        "error": job.error,
        "now": time.time(),
    }


def _spawn_recorder(job, request):
    base = getattr(settings, "XROOM_BOT_BASE_URL", "") or request.build_absolute_uri(
        "/"
    )
    root = Path(settings.BASE_DIR)
    (root / "logs").mkdir(exist_ok=True)
    log = open(root / "logs" / f"record-{job.id}.log", "ab")
    p = subprocess.Popen(
        [
            sys.executable,
            str(root / "manage.py"),
            "record_room",
            job.room.slug,
            "--url",
            base.rstrip("/"),
            "--job",
            str(job.id),
        ],
        cwd=root,
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,  # survives this worker being recycled
        close_fds=True,
    )
    threading.Thread(target=p.wait, daemon=True).start()  # no zombie process
    job.pid = p.pid
    job.save(update_fields=["pid"])


@require_POST
def recording_start(request, slug):
    room = get_object_or_404(Room, slug=slug, status=Room.Status.ACTIVE)
    me = _presenter_member(request, room)
    if not me:
        return JsonResponse(
            {"error": "forbidden", "message": "اجازه ضبط ندارید"}, status=403
        )
    if not room.allow_recording:
        return JsonResponse(
            {"error": "disabled", "message": "مجوز ضبط اتاق فعال نشده است"}, status=403
        )

    _reap_dead_jobs()
    cap = getattr(settings, "XROOM_MAX_RECORDINGS", 2)
    if RecordingJob.objects.filter(state__in=LIVE_STATES).count() >= cap:
        return JsonResponse(
            {
                "error": "busy",
                "message": "ظرفیت ضبط همزمان سرور تکمیل است؛ کمی بعد تلاش کنید",
            },
            status=409,
        )
    try:
        with transaction.atomic():
            job = RecordingJob.objects.create(room=room, started_by=me)
    except IntegrityError:
        return JsonResponse(
            {"error": "already", "message": "ضبط این اتاق از قبل در جریان است"},
            status=409,
        )

    try:
        _spawn_recorder(job, request)
    except Exception as e:
        job.state = RecordingJob.State.FAILED
        job.error = f"spawn failed: {e}"[:300]
        job.ended_at = timezone.now()
        job.save()
        return JsonResponse(
            {"error": "spawn", "message": "شروع ضبط ناموفق بود"}, status=500
        )
    return JsonResponse(_job_json(job))


@require_POST
def recording_stop(request, slug):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse(
            {"error": "forbidden", "message": "اجازه ضبط ندارید"}, status=403
        )

    job = RecordingJob.objects.filter(
        room=room,
        state__in=(RecordingJob.State.STARTING, RecordingJob.State.RECORDING),
    ).first()
    if not job:
        return JsonResponse(
            {"error": "none", "message": "ضبطی در جریان نیست"}, status=409
        )

    job.stop_requested = True
    if job.state == RecordingJob.State.RECORDING:
        job.state = RecordingJob.State.STOPPING  # instant feedback in the UI
    job.save(update_fields=["stop_requested", "state"])
    return JsonResponse(_job_json(job))


def recording_status(request, slug):
    room = get_object_or_404(Room, slug=slug)
    if not _presenter_member(request, room):
        return JsonResponse({"error": "forbidden"}, status=403)
    _reap_dead_jobs()
    return JsonResponse(_job_json(RecordingJob.objects.filter(room=room).first()))
