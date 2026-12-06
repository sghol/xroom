from django.contrib import admin
from django.urls import path
from members import views
from rooms import views as room_views

urlpatterns = [
    path("", room_views.home, name="home"),
    path("admin/", admin.site.urls),
    path("c/<slug:slug>/", views.login, name="login"),
    path("c/<slug:slug>/guest/", views.guest_join, name="guest_join"),
    path("r/<slug:slug>/", views.room_session, name="room_session"),
    path("r/<slug:slug>/logout/", views.room_logout, name="room_logout"),
    path("r/<slug:slug>/chat/", views.chat_history, name="chat_history"),
    path("r/<slug:slug>/chat/send/", views.chat_send, name="chat_send"),
]
