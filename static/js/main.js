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
