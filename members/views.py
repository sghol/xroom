from django.shortcuts import render

# members/views.py (or your auth view)
from django.shortcuts import redirect, render
from django.contrib.auth import authenticate
from .models import Member
from rooms.models import Room
from .galene_utils import generate_galene_token

def member_login(request):
    if request.method == "POST":
        username = request.POST.get("username")
        password = request.POST.get("password")
        room_id = request.POST.get("room_id") # Passed from your login form

        # 1. Authenticate against your Django Member model
        try:
            member = Member.objects.get(username=username, password=password)
        except Member.DoesNotExist:
            return render(request, "login.html", {"error": "Invalid credentials"})

        # Check if member is active and not expired
        if member.status != Member.Status.ACTIVE:
            return render(request, "login.html", {"error": "Account is inactive"})

        # 2. Verify the member is assigned to the requested room
        room = Room.objects.get(id=room_id)
        if not room.members.filter(id=member.id).exists():
            return render(request, "login.html", {"error": "You are not a member of this room"})

        # 3. Generate the JWT and redirect to Galene
        token = generate_galene_token(member, room.name)
        galene_url = f"https://your-galene-server.com/group/{room.name}/?token={token}"
        return redirect(galene_url)

    # GET request: show login form with a list of rooms
    rooms = Room.objects.all()
    return render(request, "members/login.html", {"rooms": rooms})

