from pathlib import Path
from dotenv import load_dotenv
import os

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")
ENVIRONMENT = os.environ.get("ENVIRONMENT", "dev")
IS_PROD = ENVIRONMENT == "prod"

# SECURITY WARNING: keep the secret key used in production secret!
SECRET_KEY = "django-insecure-vsa7wby6-w)g8q$uiclz(zm&$5^o-#6zac@4@kx2s@^7sq$uvz"

# HTTPS-only settings: only in production
if IS_PROD:
    SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
    SESSION_COOKIE_SECURE = True
    CSRF_COOKIE_SECURE = True

# SECURITY WARNING: don't run with debug turned on in production!
DEBUG = True
ALLOWED_HOSTS = ["live.artanlms.ir", "localhost", "127.0.0.1"]
CSRF_TRUSTED_ORIGINS = ["https://live.artanlms.ir"]

# auto session expire on browser close and after 8 hrs
SESSION_EXPIRE_AT_BROWSER_CLOSE = True
SESSION_COOKIE_AGE = 60 * 60 * 8  # also a hard limit of 8 hours

# Application definition
INSTALLED_APPS = [
    "jalali_date",
    "import_export",
    "django_bootstrap5",
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "rooms.apps.RoomsConfig",
    "members.apps.MembersConfig",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [BASE_DIR / "templates"],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"


# Database
# https://docs.djangoproject.com/en/6.1/ref/settings/#databases

DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": BASE_DIR / "db.sqlite3",
    }
}


# Password validation
# https://docs.djangoproject.com/en/6.1/ref/settings/#auth-password-validators

AUTH_PASSWORD_VALIDATORS = [
    {
        "NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.MinimumLengthValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.CommonPasswordValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.NumericPasswordValidator",
    },
]


# Internationalization
# https://docs.djangoproject.com/en/6.1/topics/i18n/
TRUSTED_PROXIES = {"127.0.0.1"}
LANGUAGE_CODE = "fa"
TIME_ZONE = "Asia/Tehran"
USE_I18N = True
USE_TZ = True

# Email
# https://docs.djangoproject.com/en/6.1/topics/email/#topic-email-configuration
MAILERS = {
    "default": {
        "BACKEND": "django.core.mail.backends.console.EmailBackend",
    },
}

# Static files (CSS, JavaScript, Images)
# because galene might use /static/
STATIC_URL = "/static/"
STATICFILES_DIRS = [
    BASE_DIR / "static",
]
STATIC_ROOT = BASE_DIR / "staticfiles"

# MEDIA FILES CONFIGURATION
MEDIA_URL = "/media/"
MEDIA_ROOT = BASE_DIR / "media"


# default settings (optional)
JALALI_DATE_DEFAULTS = {
    "LIST_DISPLAY_AUTO_CONVERT": True,
    "Strftime": {
        "date": "%Y/%m/%d",
        "datetime": "%H:%M | %Y/%m/%d",
    },
}

# Allow uploads up to 100 MB
DATA_UPLOAD_MAX_MEMORY_SIZE = 100 * 1024 * 1024
FILE_UPLOAD_MAX_MEMORY_SIZE = 100 * 1024 * 1024

# # ---- recording bot ----
# # dev: empty = the bot opens the same address the request came from (127.0.0.1:8000)
# # prod: the public address, so page, static files and Galene work as for users
# XROOM_BOT_BASE_URL = "https://live.artanlms.ir" if IS_PROD else ""
# XROOM_MAX_RECORDINGS = 2        # simultaneous recordings on this server
# XROOM_REC_MAX_HOURS = 4         # hard time limit per recording
# XROOM_REC_IDLE_MINUTES = 0      # stop when the room is empty; 0 turns this off
# XROOM_BOT_NO_SANDBOX = os.environ.get("XROOM_BOT_NO_SANDBOX") == "1"
# XROOM_REC_TMP = "/var/tmp/xroom-rec" if IS_PROD else None  # raw file while recording

# ============================================================
# Server-side recording mixer
# ============================================================
XROOM_MIX_WINDOW_SECONDS = 300
XROOM_MIX_TICK_SECONDS = 10
XROOM_MIX_CANVAS = (1280, 720)
XROOM_MIX_FPS = 25

if IS_PROD:
    # Production Galene server
    XROOM_RECORDINGS_DIR = os.environ.get(
        "XROOM_RECORDINGS_DIR",
        "/var/lib/galene/recordings",
    )

    XROOM_MIX_WORK_DIR = os.environ.get(
        "XROOM_MIX_WORK",
        "/var/lib/xroom/mix",
    )

    XROOM_GALENE_TIME_ZONE = os.environ.get(
        "XROOM_GALENE_TIME_ZONE",
        "UTC",
    )

else:
    # Local development
    XROOM_RECORDINGS_DIR = os.environ.get(
        "XROOM_RECORDINGS_DIR",
        "/home/saeed/dev/galene/recordings",
    )

    XROOM_MIX_WORK_DIR = os.environ.get(
        "XROOM_MIX_WORK",
        str(MEDIA_ROOT / "_mix"),
    )

    XROOM_GALENE_TIME_ZONE = os.environ.get(
        "XROOM_GALENE_TIME_ZONE",
        "Asia/Tehran",
    )

# Backward compatibility with other modules
XROOM_MIX_WORK = XROOM_MIX_WORK_DIR
# ======
# GALENE
# ======
if IS_PROD:
    BASE_URL = "https://live.artanlms.ir"
    GALENE_API_URL = "http://127.0.0.1:8443"  # server-to-server, direct to Galene
    GALENE_PUBLIC_URL = "https://live.artanlms.ir"
    GALENE_VERIFY_TLS = True
else:
    BASE_URL = "http://127.0.0.1:8000"
    GALENE_API_URL = "https://127.0.0.1:8443"
    GALENE_PUBLIC_URL = "https://127.0.0.1:8443"
    GALENE_VERIFY_TLS = False

GALENE_JWT_SECRET = "5429556b1f1e117e0e0fc2129921dece0aefd0bd0cb1596507f8b1b23d216fe2"
GALENE_ADMIN_USER = "admin"
GALENE_ADMIN_PASSWORD = "123"
GALENE_VERIFY_TLS = False

# config/settings.py
import urllib3

if DEBUG and not GALENE_VERIFY_TLS:
    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
