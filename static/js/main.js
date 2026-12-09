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
