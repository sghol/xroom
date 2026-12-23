# rooms/models.py
import os, re
from django.utils import timezone
from django.db import models

from .galene import sync_room_to_galene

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
    public_chat = models.BooleanField("چت عمومی", default=False)
    hide_users = models.BooleanField("عدم نمایش کاربران به یکدیگر", default=False)
    max_file_size_mb = models.PositiveIntegerField( "حداکثر حجم فایل (مگابایت)", default=50)
    current_file = models.ForeignKey(
        "RoomFile",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
        verbose_name="فایل در حال ارائه",
    )
    members = models.ManyToManyField(
        "members.Member",
        verbose_name="اعضا",
        blank=True,
        related_name="rooms",
    )
    timer_started_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField("تاریخ ایجاد", auto_now_add=True)
    updated_at = models.DateTimeField("آخرین بروزرسانی", auto_now=True)

    class Meta:
        verbose_name = "اتاق"
        verbose_name_plural = "اتاق‌ها"
        ordering = ["-created_at"]

    def save(self, *args, **kwargs):
        super().save(*args, **kwargs)
        sync_room_to_galene(self)


    def __str__(self):
        return self.name


class Recording(models.Model):
    room = models.ForeignKey(
        "Room",
        on_delete=models.CASCADE,
        related_name="recordings",
        verbose_name="اتاق",
    )
    file = models.FileField(upload_to="recordings/%Y/%m/")  # Organizes by year/month
    uploaded_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-uploaded_at"]
        verbose_name = "ضبط"
        verbose_name_plural = "ضبط ها"

    def __str__(self):
        return f"Recording for {self.room.slug} at {self.uploaded_at}"


# ====================
# UPLOAD
# ====================
# rooms/models.py — top of file
ALLOWED_ROOM_FILE_EXTS = {
    # images
    ".jpg": "image",
    ".jpeg": "image",
    ".png": "image",
    ".gif": "image",
    ".webp": "image",
    ".svg": "image",
    # videos
    ".mp4": "video",
    ".webm": "video",
    ".ogg": "video",
    ".mov": "video",
    ".mkv": "video",
    # audio
    ".mp3": "audio",
    ".wav": "audio",
    ".m4a": "audio",
    ".oga": "audio",
    # docs
    ".pdf": "pdf",
}


def room_file_upload_path(instance, filename):
    safe = os.path.basename(filename)
    safe = re.sub(r"[^\w.\-]+", "_", safe)
    stamp = timezone.now().strftime("%Y%m%d%H%M%S")
    return f"room_files/{instance.room.slug}/{stamp}_{safe}"


class RoomFile(models.Model):
    class FileType(models.TextChoices):
        IMAGE = "image", "تصویر"
        VIDEO = "video", "ویدیو"
        AUDIO = "audio", "صدا"
        PDF = "pdf", "PDF"

    room = models.ForeignKey("Room", on_delete=models.CASCADE, related_name="files")
    uploaded_by = models.ForeignKey(
        "members.Member",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="room_files",
    )
    file = models.FileField("فایل", upload_to=room_file_upload_path)
    name = models.CharField("نام", max_length=200, blank=True)
    file_type = models.CharField(
        "نوع", max_length=10, choices=FileType.choices, blank=True
    )
    size = models.PositiveBigIntegerField("حجم (مگابایت)", default=0)
    uploaded_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-uploaded_at"]
        verbose_name = "فایل اتاق"
        verbose_name_plural = "فایل‌های اتاق"

    def save(self, *args, **kwargs):
        # Everything below reads from the actual file on disk —
        # nothing here trusts a human's input.
        if self.file:
            try:
                self.size = round(self.file.size / 2**20, 2)
            except ValueError, OSError:
                # File not yet saved to storage (first .save() call in some backends)
                pass

            ext = os.path.splitext(self.file.name)[1].lower()
            if not self.file_type:
                self.file_type = ALLOWED_ROOM_FILE_EXTS.get(ext, "")

            if not self.name:
                self.name = os.path.basename(self.file.name)[:200]

        super().save(*args, **kwargs)

    def __str__(self):
        return f"{self.name}/{self.room.slug}"


# ---- add to rooms/models.py (anywhere after class Recording) ----
class RecordingJob(models.Model):
    """One server-side recording run. The record button creates it, the bot
    (manage.py record_room --job ID) updates it, the UI polls it."""

    class State(models.TextChoices):
        STARTING = "starting", "در حال آماده‌سازی"
        RECORDING = "recording", "در حال ضبط"
        STOPPING = "stopping", "در حال ذخیره"
        DONE = "done", "تمام شد"
        FAILED = "failed", "ناموفق"

    room = models.ForeignKey(
        "Room", on_delete=models.CASCADE, related_name="recording_jobs"
    )
    state = models.CharField(
        max_length=12, choices=State.choices, default=State.STARTING
    )
    started_by = models.ForeignKey(
        "members.Member",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    started_at = models.DateTimeField(null=True, blank=True)  # first recorded frame
    ended_at = models.DateTimeField(null=True, blank=True)
    last_seen = models.DateTimeField(default=timezone.now)  # bot heartbeat
    stop_requested = models.BooleanField(default=False)
    recording = models.ForeignKey(
        "Recording", null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    error = models.CharField(max_length=300, blank=True)
    pid = models.PositiveIntegerField(null=True, blank=True)

    class Meta:
        ordering = ["-id"]
        constraints = [
            # at most ONE live recording per room, enforced by the database
            models.UniqueConstraint(
                fields=["room"],
                condition=models.Q(state__in=["starting", "recording", "stopping"]),
                name="one_active_recording_per_room",
            )
        ]

    def __str__(self):
        return f"{self.room.slug} #{self.id} {self.state}"
