# config/urls.py
from django.conf import settings
from django.conf.urls.static import static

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
    # upload
    path("r/<slug:slug>/files/", views.file_list, name="file_list"),
    path("r/<slug:slug>/files/upload/", views.file_upload, name="file_upload"),
    path("r/<slug:slug>/files/<int:pk>/delete/", views.file_delete, name="file_delete"),
]

if settings.DEBUG:
    urlpatterns += static(settings.MEDIA_URL, document_root=settings.MEDIA_ROOT)
