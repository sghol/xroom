from django.contrib import admin
from django.urls import path, reverse
from django.utils.html import format_html
from django.utils.safestring import mark_safe 
from django.shortcuts import redirect, get_object_or_404
from jalali_date.admin import ModelAdminJalaliMixin

from .models import Room, Recording, RoomFile


@admin.register(Room)
class RoomAdmin(ModelAdminJalaliMixin, admin.ModelAdmin):
    # Added public_link and admin_enter to the list
    list_display = ["room_id", "name", "slug", "status", "public_link", "admin_enter", "close_room_action"]
    list_filter = ["status"]
    search_fields = ["name", "slug"]
    list_editable = ("status",)
    filter_horizontal = ["members"]
    actions = ["close_selected_rooms", "reopen_selected_rooms"]

    def get_urls(self):
        urls = super().get_urls()
        custom_urls = [
            path(
                '<int:room_id>/close/',
                self.admin_site.admin_view(self.close_room_view),
                name='room-close',
            ),
            # New URL for the admin bypass
            path(
                '<int:room_id>/enter/',
                self.admin_site.admin_view(self.admin_enter_view),
                name='room-admin-enter',
            ),
        ]
        return custom_urls + urls

    def close_room_view(self, request, room_id):
        room = get_object_or_404(Room, id=room_id)
        room.status = Room.Status.CLOSED
        room.save(update_fields=["status"])
        self.message_user(request, f'اتاق "{room.name}" با موفقیت بسته شد.')
        return redirect(request.META.get("HTTP_REFERER", "../"))

    def admin_enter_view(self, request, room_id):
        """Bypasses login and enters the room as a virtual 'Support' operator."""
        from members.models import Member
        
        room = get_object_or_404(Room, id=room_id)
        admin_user = request.user
        
        # 1. Create a unique username for this support session 
        # (prevents conflicts if you enter multiple rooms)
        support_username = f"support_{admin_user.id}_{room.id}"
        display_name = f"پشتیبانی ({admin_user.username})"
        
        # 2. Find or create the virtual support member
        support_member = Member.objects.filter(username=support_username).first()
        
        if not support_member:
            support_member = Member.objects.create(
                username=support_username,
                password="admin_bypass",  # Dummy password, never used for login
                role=Member.Role.OPERATOR,
                status=Member.Status.ACTIVE,
                display_name=display_name,
                expires_at=None,
            )
            room.members.add(support_member)
        else:
            # Ensure they still have operator powers if you ever changed it
            if support_member.role != Member.Role.OPERATOR:
                support_member.role = Member.Role.OPERATOR
                support_member.save(update_fields=["role"])
        
        # 3. Inject the support member's session (impersonate the support user)
        request.session['member_id'] = support_member.id
        request.session.cycle_key()  # Security best practice
        
        # 4. Redirect straight to the room session
        return redirect('room_session', slug=room.slug)

    @admin.display(description='شناسه اتاق', ordering='id')
    def room_id(self, obj):
        return obj.id

    @admin.display(description='لینک عمومی')
    def public_link(self, obj):
        url = f'/c/{obj.slug}/'
        # Readonly input makes it very easy to click and copy
        return format_html(
            '<input type="text" value="{}" readonly onclick="this.select()" '
            'style="width: 130px; font-size: 11px; direction: ltr; text-align: center;">',
            url
        )

    @admin.display(description='ورود مدیر')
    def admin_enter(self, obj):
        url = reverse('admin:room-admin-enter', args=[obj.pk])
        return format_html(
            '<a href="{}" target="_blank" style="color: green; font-weight: bold;">ورود مستقیم</a>',
            url
        )

    @admin.display(description='عملیات')
    def close_room_action(self, obj):
        if obj.status == Room.Status.CLOSED:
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
