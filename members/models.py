from django.db import models


class Member(models.Model):
    class Status(models.TextChoices):
        ACTIVE = "active", "فعال"
        INACTIVE = "inactive", "غیرفعال"

    class Role(models.TextChoices):
        OPERATOR = "operator", "اپراتور"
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
    allow_multiple_sessions = models.BooleanField(
        "ورود همزمان",
        default=False,
    )
    created_at = models.DateTimeField("تاریخ ایجاد", auto_now_add=True)
    updated_at = models.DateTimeField("تاریخ بروزرسانی", auto_now=True)

    class Meta:
        verbose_name = "عضو"
        verbose_name_plural = "اعضا"
        ordering = ["-created_at"]

    def __str__(self):
        return self.display_name
