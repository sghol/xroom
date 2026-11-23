# import members from csv file
# members/resources.py
from import_export import fields, resources
from import_export.widgets import ManyToManyWidget
from rooms.models import Room
from .models import Member


def field(name):
    return fields.Field(
        attribute=name,
        column_name=Member._meta.get_field(name).verbose_name,
    )


class StrictManyToManyWidget(ManyToManyWidget):
    """Like ManyToManyWidget, but unknown values become an error instead of being ignored."""

    def clean(self, value, row=None, **kwargs):
        queryset = super().clean(value, row, **kwargs)
        wanted = {
            v.strip() for v in str(value or "").split(self.separator) if v.strip()
        }
        found = {str(v) for v in queryset.values_list(self.field, flat=True)}
        missing = wanted - found
        if missing:
            raise ValueError(f'اتاق نامعتبر: {", ".join(sorted(missing))}')
        return queryset


class MemberResource(resources.ModelResource):
    username = field("username")
    password = field("password")
    display_name = field("display_name")
    role = field("role")
    rooms = fields.Field(
        attribute="rooms",
        column_name="شناسه اتاق‌ها",
        widget=StrictManyToManyWidget(Room, separator=",", field="id"),
    )

    class Meta:
        model = Member
        fields = ["username", "password", "display_name", "role", "rooms"]
        import_id_fields = ["username"]
        clean_model_instances = True
        skip_unchanged = True
