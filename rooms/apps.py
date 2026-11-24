from django.apps import AppConfig


class RoomsConfig(AppConfig):
    name = "rooms"
    verbose_name = "بخش اتاق ها"

    def ready(self):
        import rooms.signals
