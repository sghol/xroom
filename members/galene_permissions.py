# members/galene_permissions.py
from .models import Member

def get_galene_permissions(role: str) -> list:
    """
    Map Django roles to Galene's pre-expanded permission lists.
    Reference: https://github.com/jech/galene/issues/313#issuecomment-4164619164
    """
    if role == Member.Role.OPERATOR:
        # Operators can kick, present, message, and manage tokens
        return ["op", "present", "message", "caption", "token", "record"]
    elif role == Member.Role.PRESENTER:
        # Presenters can share screen/video and chat
        # only operator can allow mic/cam access
        return ["op", "present", "message", "record"]
    else:  # PARTICIPANT
        # Participants can view and listen (minimal permissions)
        return ["message"] # Or an empty list if they should be completely passive
