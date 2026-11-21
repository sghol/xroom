from django.contrib import admin
from .models import Room
from jalali_date.admin import ModelAdminJalaliMixin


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

