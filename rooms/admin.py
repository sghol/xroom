from django.contrib import admin
from django.utils.html import format_html
from django.urls import path, reverse
from django.shortcuts import redirect, get_object_or_404
from django.conf import settings
from jalali_date.admin import ModelAdminJalaliMixin

from .models import Room, Recording, RoomFile


@admin.register(Room)
class RoomAdmin(ModelAdminJalaliMixin, admin.ModelAdmin):
    # Replaced 'name' with 'room_name_link' and removed 'close_room_action'
    list_display = ["room_id", "room_name_link", "slug", "status", "public_link", "admin_enter"]
    list_filter = ["status"]
    search_fields = ["name", "slug"]
    list_editable = ("status",)
    filter_horizontal = ["members"]
    actions = ["close_selected_rooms", "reopen_selected_rooms"]

    def get_urls(self):
        urls = super().get_urls()
        custom_urls = [
            # Removed the close URL, kept only the admin enter URL
            path(
                '<int:room_id>/enter/',
                self.admin_site.admin_view(self.admin_enter_view),
                name='room-admin-enter',
            ),
        ]
        return custom_urls + urls

    def admin_enter_view(self, request, room_id):
        """Bypasses login and enters the room as a virtual 'Support' operator."""
        from members.models import Member
        
        room = get_object_or_404(Room, id=room_id)
        admin_user = request.user
        
        support_username = f"support_{admin_user.id}_{room.id}"
        display_name = f"پشتیبانی ({admin_user.username})"
        
        support_member = Member.objects.filter(username=support_username).first()
        
        if not support_member:
            support_member = Member.objects.create(
                username=support_username,
                password="admin_bypass",
                role=Member.Role.OPERATOR,
                status=Member.Status.ACTIVE,
                display_name=display_name,
                expires_at=None,
            )
            room.members.add(support_member)
        else:
            if support_member.role != Member.Role.OPERATOR:
                support_member.role = Member.Role.OPERATOR
                support_member.save(update_fields=["role"])
        
        request.session['member_id'] = support_member.id
        request.session.cycle_key()
        
        return redirect('room_session', slug=room.slug)

    @admin.display(description='شناسه اتاق', ordering='id')
    def room_id(self, obj):
        return obj.id

    @admin.display(description='نام اتاق', ordering='name')
    def room_name_link(self, obj):
        """Clickable room name that goes to the admin detail page."""
        url = reverse('admin:rooms_room_change', args=[obj.pk])
        return format_html('<a href="{}" style="font-weight: bold;">{}</a>', url, obj.name)

    @admin.display(description='لینک عمومی')
    def public_link(self, obj):
        """Full clickable public link using BASE_URL from settings."""
        base_url = getattr(settings, 'BASE_URL', '')
        full_url = f"{base_url}/c/{obj.slug}/"
        return format_html(
            '<a href="{}" target="_blank" style="color: dodgerblue; text-decoration: none;">{}</a>',
            full_url, full_url
        )

    @admin.display(description='ورود مدیر')
    def admin_enter(self, obj):
        url = reverse('admin:room-admin-enter', args=[obj.pk])
        return format_html(
            '<a href="{}" target="_blank" style="color: green; font-weight: bold;">ورود مستقیم</a>',
            url
        )


    def save_model(self, request, obj, form, change):
            """Trigger cleanup when status changes to CLOSED via inline editing."""
            if change and obj.status == Room.Status.CLOSED:
                try:
                    old_obj = Room.objects.get(pk=obj.pk)
                    if old_obj.status != Room.Status.CLOSED:
                        from rooms.views import reset_room_session
                        reset_room_session(obj)
                except Room.DoesNotExist:
                    pass
            super().save_model(request, obj, form, change)

    @admin.action(description='بستن اتاق‌های انتخاب شده')
    def close_selected_rooms(self, request, queryset):
        """Trigger cleanup for each room when using the bulk action."""
        from rooms.views import reset_room_session
        for room in queryset.filter(status=Room.Status.ACTIVE):
            room.status = Room.Status.CLOSED
            room.save(update_fields=["status"])
            reset_room_session(room)
        self.message_user(request, f'{queryset.count()} اتاق بسته شد.')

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
