# members/modal.py
from django.db import models
from django.utils import timezone

class Member(models.Model):
    class Status(models.TextChoices):
        ACTIVE = "active", "فعال"
        INACTIVE = "inactive", "غیرفعال"

    class Role(models.TextChoices):
        OPERATOR = "op", "اپراتور"
        PRESENTER = "presenter", "ارائه‌دهنده"
        PARTICIPANT = "participant", "شرکت‌کننده"

    username = models.CharField("نام کاربری", max_length=150, unique=True)
    password = models.CharField("رمز عبور", max_length=128)
    display_name = models.CharField("نام نمایشی", max_length=150)
    expires_at = models.DateTimeField("تاریخ انقضا", null=True, blank=True)
    status = models.CharField(
        "وضعیت",
        max_length=20,
        choices=Status.choices,
        default=Status.ACTIVE,
    )
    role = models.CharField(
        "نقش",
        max_length=20,
        choices=Role.choices,
        default=Role.PARTICIPANT,
    )
    allow_multiple_sessions = models.BooleanField("ورود همزمان", default=True)
    created_at = models.DateTimeField("تاریخ ایجاد", auto_now_add=True)
    updated_at = models.DateTimeField("تاریخ بروزرسانی", auto_now=True)

    class Meta:
        verbose_name = "عضو"
        verbose_name_plural = "اعضا"
        ordering = ["-created_at"]

    def __str__(self):
        return self.display_name

class ChatMessage(models.Model):
    room = models.ForeignKey("rooms.Room", on_delete=models.CASCADE, related_name="chat_messages")
    sender_key = models.CharField(max_length=40)            # "m12" = member 12, "g3fa9..." = guest
    sender_name = models.CharField(max_length=100)
    sender_is_presenter = models.BooleanField(default=False)
    to_key = models.CharField(max_length=40, blank=True)    # "" = everyone, "presenters", or one person's key
    to_name = models.CharField(max_length=100, blank=True)
    text = models.CharField(max_length=500)
    is_pinned = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["id"]
        indexes = [models.Index(fields=["room", "id"])]

class IPBan(models.Model):
    ip = models.GenericIPAddressField(db_index=True)

    # NULL = platform-wide ban. Set room = only this room.
    room = models.ForeignKey(
        "rooms.Room",
        null=True,
        blank=True,
        on_delete=models.CASCADE,
        related_name="ip_bans",
    )

    reason = models.CharField(max_length=255, blank=True)
    created_by = models.ForeignKey(
        "members.Member",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="ip_bans_created",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    # NULL = permanent until unbanned.
    expires_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        verbose_name = "آپی مسدود شده"
        verbose_name_plural = "آپی های مسدود شده"
        ordering = ["-created_at"]

    def is_active(self):
        return self.expires_at is None or self.expires_at > timezone.now()

    def __str__(self):
        return f"{self.ip} / {self.room or 'platform'}"


class RoomPresence(models.Model):
    """
    Maps the Galene user key seen by the operator to the client's IP.
    user_key is like: m123 or gabcdef123456
    """
    room = models.ForeignKey(
        "rooms.Room",
        on_delete=models.CASCADE,
        related_name="presence",
    )
    user_key = models.CharField(max_length=32, db_index=True)
    member = models.ForeignKey(
        "members.Member",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
    )
    ip = models.GenericIPAddressField()
    name = models.CharField(max_length=60, blank=True)
    last_seen = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["room", "user_key"],
                name="unique_room_user_key_presence",
            )
        ]

    def __str__(self):
        return f"{self.user_key} @ {self.room} ({self.ip})"
