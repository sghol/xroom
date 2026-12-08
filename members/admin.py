# members/admin.py
from django.contrib import admin
from django.utils import timezone

from jalali_date.admin import ModelAdminJalaliMixin
from import_export.admin import ImportMixin
from import_export.formats.base_formats import CSV

from .models import Member, IPBan, RoomPresence
from .resources import MemberResource
from rooms.models import Room

from django.contrib import messages
from import_export.results import RowResult


class RoomMembershipInline(admin.TabularInline):
    model = Room.members.through
    extra = 1
    verbose_name = "اتاق"
    verbose_name_plural = "اتاق‌ها"


@admin.register(Member)
class MemberAdmin(ModelAdminJalaliMixin, ImportMixin, admin.ModelAdmin):
    list_display = ["username", "display_name", "role", "status", "expires_at"]
    list_filter = ["role", "status"]
    search_fields = ["username", "display_name"]
    list_editable = ("status",)
    inlines = [RoomMembershipInline]
    # import_export pkg
    resource_classes = [MemberResource]
    formats = [CSV]
    def add_success_message(self, result, request):
        totals = result.totals
        messages.success(
            request,
            'ورود اطلاعات انجام شد: '
            f'{totals[RowResult.IMPORT_TYPE_NEW]} مورد جدید، '
            f'{totals[RowResult.IMPORT_TYPE_UPDATE]} به‌روزرسانی، '
            f'{totals[RowResult.IMPORT_TYPE_SKIP]} بدون تغییر.',
        )



@admin.register(IPBan)
class IPBanAdmin(admin.ModelAdmin):
    list_display = ("ip", "room", "created_by", "created_at", "expires_at", "active")
    list_filter = ("room",)
    search_fields = ("ip", "reason")
    actions = ("unban",)

    @admin.display(boolean=True)
    def active(self, obj):
        return obj.expires_at is None or obj.expires_at > timezone.now()

    @admin.action(description="Unban selected (expire now)")
    def unban(self, request, queryset):
        queryset.update(expires_at=timezone.now())


@admin.register(RoomPresence)
class RoomPresenceAdmin(admin.ModelAdmin):
    list_display = ("room", "user_key", "name", "ip", "last_seen")
    search_fields = ("user_key", "name", "ip")
    list_filter = ("room",)

