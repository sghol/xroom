from django.db import models


class Room(models.Model):
    class Status(models.TextChoices):
        ACTIVE = ("active", "فعال")
        INACTIVE = ("inactive", "غیرفعال")

    name = models.CharField("نام اتاق", max_length=200)
    slug = models.SlugField(
        "پیوند اتاق", unique=True, help_text="فقط حروف انگلیس اعداد و خط تیره"
    )
    status = models.CharField(
        "وضعیت کلاس", choices=Status.choices, default=Status.ACTIVE
    )
    allow_guests = models.BooleanField("اجازه ورود مهمان", default=False)
    requier_operator = models.BooleanField("الزام حضور اوپراتور", default=True)
    allow_recording = models.BooleanField("امکان ضبط جلسه", default=False)
    members = models.ManyToManyField(
        'members.Member',
        verbose_name='اعضا',
        blank=True,
        related_name='rooms',
    )
    created_at = models.DateTimeField("تاریخ ایجاد", auto_now_add=True)
    updated_at = models.DateTimeField("آخرین بروزرسانی", auto_now=True)

    class Meta:
        verbose_name = "اتاق"
        verbose_name_plural = "اتاق‌ها"
        ordering = ["-created_at"]

    def __str__(self):
        return self.name
