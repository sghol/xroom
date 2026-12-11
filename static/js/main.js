// Collapsible sidebar sections (users / chat)
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".collapse-toggle");
  if (!btn) return;

  const section = btn.closest(".room-users, .room-chat");
  if (!section) return;

  const collapsed = section.classList.toggle("collapsed");
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.setAttribute("aria-label", collapsed ? "باز کردن" : "جمع کردن");
});

// room form
const roomForm = document.getElementById("room-form");
const roomNameInput = document.getElementById("room-name");
roomForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  const roomName = roomNameInput.value.trim();
  if (!roomName) return roomNameInput.focus();
  window.location.href = `/c/${roomName}`;
});

// ================================
// Member Login / Guest Login
// ================================
// Login page: toggle between member login and guest login
const loginForm = document.getElementById("login-form");
if (loginForm) {
  const toggleBtn   = document.getElementById("toggle-mode");
  const submitBtn   = document.getElementById("submit-btn");
  const credFields  = document.getElementById("credentials-fields");
  const guestFields = document.getElementById("guest-fields");

  let mode = "login"; // "login" | "guest"

  const setMode = (newMode) => {
    mode = newMode;
    const isGuest = mode === "guest";

    // Point the form at the right endpoint
    loginForm.action = isGuest
      ? loginForm.dataset.guestAction
      : loginForm.dataset.loginAction;

    // Swap visible fields and disable the hidden ones so they don't submit
    if (credFields) {
      credFields.hidden = isGuest;
      credFields.querySelectorAll("input").forEach(el => (el.disabled = isGuest));
    }
    if (guestFields) {
      guestFields.hidden = !isGuest;
      guestFields.querySelectorAll("input").forEach(el => (el.disabled = !isGuest));
    }

    if (submitBtn) {
      submitBtn.textContent = isGuest ? "ورود مهمان" : "ورود به اتاق";
    }
    if (toggleBtn) {
      toggleBtn.textContent = isGuest ? "بازگشت" : "ورود مهمان";
      toggleBtn.setAttribute("aria-pressed", String(isGuest));
    }

    const target = (isGuest ? guestFields : credFields)?.querySelector("input");
    target?.focus();
  };

  toggleBtn?.addEventListener("click", () => {
    setMode(mode === "guest" ? "login" : "guest");
  });
}
