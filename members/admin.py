# members/admin.py
from django.contrib import admin
from jalali_date.admin import ModelAdminJalaliMixin
from .models import Member
from rooms.models import Room


class RoomMembershipInline(admin.TabularInline):
    model = Room.members.through
    extra = 1
    verbose_name = 'اتاق'
    verbose_name_plural = 'اتاق‌ها'

@admin.register(Member)
class MemberAdmin(ModelAdminJalaliMixin, admin.ModelAdmin):
    list_display = ['username', 'display_name', 'role', 'status', 'expires_at']
    list_filter = ['role', 'status']
    search_fields = ['username', 'display_name']
    inlines = [RoomMembershipInline]



