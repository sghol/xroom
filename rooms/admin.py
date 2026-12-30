from django.contrib import admin
from django.urls import path, reverse
from django.utils.html import format_html
from django.utils.safestring import mark_safe 
from django.shortcuts import redirect, get_object_or_404
from jalali_date.admin import ModelAdminJalaliMixin

from .models import Room, Recording, RoomFile

@admin.register(Room)
class RoomAdmin(ModelAdminJalaliMixin, admin.ModelAdmin):
    list_display = ["room_id", "name", "slug", "status", "created_at", "close_room_action"]
    list_filter = ["status"]
    search_fields = ["name", "slug"]
    list_editable = ("status",)
    filter_horizontal = ["members"]
    actions = ["close_selected_rooms", "reopen_selected_rooms"]

    def get_urls(self):
        """Add a custom URL for the one-click close button."""
        urls = super().get_urls()
        custom_urls = [
            path(
                '<int:room_id>/close/',
                self.admin_site.admin_view(self.close_room_view),
                name='room-close',
            ),
        ]
        return custom_urls + urls

    def close_room_view(self, request, room_id):
        """The actual backend logic for the one-click button."""
        room = get_object_or_404(Room, id=room_id)
        room.status = Room.Status.CLOSED
        room.save(update_fields=["status"])
        self.message_user(request, f'اتاق "{room.name}" با موفقیت بسته شد.')
        # Redirect back to the admin list
        return redirect(request.META.get("HTTP_REFERER", "../"))

    @admin.display(description='شناسه اتاق', ordering='id')
    def room_id(self, obj):
        return obj.id

    @admin.display(description='عملیات')
    def close_room_action(self, obj):
        if obj.status == Room.Status.CLOSED:
            # Use mark_safe because there are no {} placeholders
            return mark_safe('<span style="color: gray;">بسته شده ✓</span>')
        
        url = reverse('admin:room-close', args=[obj.pk])
        return format_html(
            '<a href="{}" style="color: red; font-weight: bold;">بستن اتاق</a>',
            url
        )

    @admin.action(description='بستن اتاق‌های انتخاب شده')
    def close_selected_rooms(self, request, queryset):
        count = queryset.update(status=Room.Status.CLOSED)
        self.message_user(request, f'{count} اتاق بسته شد.')

    @admin.action(description='باز کردن اتاق‌های انتخاب شده')
    def reopen_selected_rooms(self, request, queryset):
        count = queryset.update(status=Room.Status.ACTIVE)
        self.message_user(request, f'{count} اتاق باز شد.')


# --- Standalone Recording Admin ---
@admin.register(Recording)
class RecordingAdmin(ModelAdminJalaliMixin, admin.ModelAdmin):
    list_display = ["room", "uploaded_at", "download_link", "file_size"]
    list_filter = ["room", "uploaded_at"]
    search_fields = ["room__slug"]
    readonly_fields = ["uploaded_at", "download_link"]
    ordering = ["-uploaded_at"]

    def download_link(self, obj):
        if obj.file:
            return format_html('<a href="{}" target="_blank">دانلود</a>', obj.file.url)
        return "-"
    download_link.short_description = "لینک دانلود"

    def file_size(self, obj):
        if obj.file:
            size = obj.file.size
            if size < 1024:
                return f"{size} B"
            elif size < 1024 * 1024:
                return f"{size / 1024:.2f} KB"
            else:
                return f"{size / (1024 * 1024):.2f} MB"
        return "-"
    file_size.short_description = "حجم فایل"

@admin.register(RoomFile)
class RoomFileAdmin(admin.ModelAdmin):
    list_display = ("name", "room", "file_type", "size", "uploaded_at")
    list_filter = ("file_type", "room")
    search_fields = ("name",)
    readonly_fields = ("file_type", "size", "uploaded_at")
    fields = ("room", "file", "name", "file_type", "size", "uploaded_at")
