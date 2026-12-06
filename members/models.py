from django.db import models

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
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["id"]
        indexes = [models.Index(fields=["room", "id"])]
