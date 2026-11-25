# members/views.py
from django.shortcuts import render, redirect, get_object_or_404
from django.conf import settings
from django.contrib import messages
from django.utils import timezone
from rooms.models import Room
from .models import Member
from .galene_utils import generate_galene_token
from .forms import LoginForm  # <-- Import the new form

def join_room(request, slug):
    room = get_object_or_404(Room, slug=slug, status=Room.Status.ACTIVE)

    # Check existing session
    member_id = request.session.get('member_id')
    logged_in_member = None
    if member_id:
        try:
            logged_in_member = Member.objects.get(id=member_id, status=Member.Status.ACTIVE)
            if logged_in_member.expires_at and logged_in_member.expires_at < timezone.now():
                logged_in_member = None
        except Member.DoesNotExist:
            logged_in_member = None

    if logged_in_member and room.members.filter(id=logged_in_member.id).exists():
        token = generate_galene_token(logged_in_member, room.slug)
        galene_url = f"{settings.GALENE_PUBLIC_URL}/group/{room.slug}/?token={token}"
        return redirect(galene_url)

    # Handle POST
    if request.method == "POST":
        form = LoginForm(request.POST)
        if form.is_valid():
            username = form.cleaned_data["username"]
            password = form.cleaned_data["password"]

            member = Member.objects.filter(
                username=username, 
                password=password, 
                status=Member.Status.ACTIVE
            ).first()

            if not member:
                messages.error(request, "نام کاربری یا رمز عبور اشتباه است.")
            elif member.expires_at and member.expires_at < timezone.now():
                messages.error(request, "حساب کاربری شما منقضی شده است.")
            elif not room.members.filter(id=member.id).exists():
                messages.error(request, "شما عضو این اتاق نیستید.")
            else:
                # Success!
                request.session['member_id'] = member.id
                token = generate_galene_token(member, room.slug)
                galene_url = f"{settings.GALENE_PUBLIC_URL}/group/{room.slug}/?token={token}"
                return redirect(galene_url)
    else:
        form = LoginForm()

    return render(request, "members/login.html", {"room": room, "form": form})
