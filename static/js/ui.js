
// static/js/ui.js
// Collapse the users and chat panels independently. CSS controls the layout.

// 1. Panel state ------------------------------------------------------------

function togglePanel(button) {
  const panel = button.closest('.room-users, .room-chat');
  if (!panel) return;

  const collapsed = panel.classList.toggle('collapsed');

  button.setAttribute('aria-expanded', String(!collapsed));
  button.setAttribute('aria-label', collapsed ? 'باز کردن' : 'جمع کردن');
}

// 2. Click handling ---------------------------------------------------------

// session.js rearranges the users toolbar. Delegation keeps the handler
// independent of button placement and covers clicks on the nested SVG.
function handleSidebarClick(event) {
  const button = event.target.closest('.collapse-toggle');
  if (button) togglePanel(button);
}

document.addEventListener('click', handleSidebarClick);
