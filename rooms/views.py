from django.shortcuts import render
from django.views.decorators.http import require_POST
from django.http import JsonResponse

from rooms.models import Room, Recording 


def home(request):
    print("home")
    return render(request, "index.html")

# members/views.py (or wherever recording_upload is)

