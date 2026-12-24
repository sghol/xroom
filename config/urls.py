# config/urls.py
from django.contrib import admin
from django.urls import path
from django.conf import settings
from django.conf.urls.static import static
from django.views.static import serve
from django.views.decorators.clickjacking import xframe_options_exempt

from members import views
from rooms import views as rooms_views

urlpatterns = [
    path("", rooms_views.home, name="home"),
    path("admin/", admin.site.urls),
    path("c/<slug:slug>/", views.login, name="login"),
    path("c/<slug:slug>/guest/", views.guest_join, name="guest_join"),
    path("r/<slug:slug>/", views.room_session, name="room_session"),
    path("r/<slug:slug>/logout/", views.room_logout, name="room_logout"),
    path("r/<slug:slug>/chat/", views.chat_history, name="chat_history"),
    path("r/<slug:slug>/chat/send/", views.chat_send, name="chat_send"),
    path("r/<slug:slug>/ban/", views.room_ban, name="room_ban"),
    path("r/<slug:slug>/chat/<int:pk>/delete/", views.chat_delete, name="chat_delete"),
    path(
        "r/<slug:slug>/chat/public/",
        views.chat_toggle_public,
        name="chat_toggle_public",
    ),
    path(
        "r/<slug:slug>/chat/<int:pk>/pin/",
        views.chat_toggle_pin,
        name="chat_toggle_pin",
    ),
    path(
        "r/<slug:group>/recording/upload/",
        views.recording_upload,
        name="recording_upload",
    ),
    path("r/<slug:slug>/recording/", views.recording_list, name="recording_list"),
    path(
        "r/<slug:slug>/recording/<int:pk>/delete/",
        views.recording_delete,
        name="recording_delete",
    ),
    # recording
    path(
        "r/<slug:slug>/recording/session/",
        views.recording_session_start,
        name="recording_session_start",
    ),
    path(
        "r/<slug:slug>/recording/session/stop/",
        views.recording_session_stop,
        name="recording_session_stop",
    ),
    path(
        "r/<slug:slug>/recording/session/status/",
        views.recording_session_status,
        name="recording_session_status",
    ),
    # upload
    path("r/<slug:slug>/files/", views.file_list, name="file_list"),
    path("r/<slug:slug>/files/upload/", views.file_upload, name="file_upload"),
    path("r/<slug:slug>/files/<int:pk>/delete/", views.file_delete, name="file_delete"),
    path(
        "r/<slug:slug>/files/<int:pk>/present/", views.file_present, name="file_present"
    ),
    path(
        "r/<slug:slug>/files/present/stop/",
        views.file_present_stop,
        name="file_present_stop",
    ),
    # room views
    path("r/<slug:slug>/close/", rooms_views.room_close, name="room_close"),
    path("r/<slug:group>/timer/", rooms_views.room_timer, name="room_timer"),
    path(
        "r/<slug:slug>/users/hide/", rooms_views.room_hide_users, name="room_hide_users"
    ),
]

if settings.DEBUG:
    urlpatterns += [
        path(
            "media/<path:path>",
            xframe_options_exempt(serve),
            {"document_root": settings.MEDIA_ROOT},
            name="media",
        ),
    ]
