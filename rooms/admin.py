from django.contrib import admin
from django.utils.html import format_html
from jalali_date.admin import ModelAdminJalaliMixin

from .models import Room, Recording, RoomFile

@admin.register(Room)
class RoomAdmin(ModelAdminJalaliMixin, admin.ModelAdmin):
    list_display = ["room_id", "name", "slug", "status", "created_at"]
    list_filter = ["status"]
    search_fields = ["name", "slug"]
    list_editable = ("status",)
    filter_horizontal = ["members"]

    @admin.display(description='شناسه اتاق', ordering='id')
    def room_id(self, obj):
        return obj.id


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
