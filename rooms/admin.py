from django.contrib import admin
from .models import Room
from jalali_date.admin import ModelAdminJalaliMixin

@admin.register(Room)
class RoomAdmin(ModelAdminJalaliMixin, admin.ModelAdmin):
    list_display = ['name', 'slug', 'status', 'created_at']
    list_filter = ['status']
    search_fields = ['name', 'slug']
    list_editable = ('status',)
    prepopulated_fields = {'slug': ('name',)}
    filter_horizontal = ['members']
