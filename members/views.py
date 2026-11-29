# members/views.py
import uuid
from django.shortcuts import render, redirect, get_object_or_404
from django.conf import settings
from django.contrib import messages
from django.utils import timezone
from rooms.models import Room
from .models import Member
from .galene_utils import generate_galene_token, generate_guest_token
from .forms import LoginForm
from django.views.decorators.http import require_POST

@require_POST
def room_logout(request, slug):
    request.session.flush()          # deletes the session on the server too
    return redirect("login", slug=slug)


def login(request, slug):
    room = get_object_or_404(Room, slug=slug, status=Room.Status.ACTIVE)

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

    return render(request, "members/login.html", {"room": room, "form": form})

@require_POST
def guest_join(request, slug):
    room = Room.objects.filter(slug=slug, allow_guests=True).first()
    if not room:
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

    member = Member.objects.filter(id=request.session.get("member_id")).first()
    guest = request.session.get("guest")

    display_name = "unknown"
    if member and room.members.filter(id=member.id).exists():
        token = generate_galene_token(member, room.slug)
        display_name = member.display_name
    elif guest and guest["room"] == slug and room.allow_guests:
        token = generate_guest_token(guest["id"], guest["name"], room.slug)
        display_name = guest["name"]
    else:
        return redirect("login", slug=slug)

    return render(request, "members/room_session.html", {
        "room": room,
        "group": room.slug,
        "galene_ws": galene_ws_url(),
        "token": token,
        "display_name": display_name
    })
