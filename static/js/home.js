
// static/js/home/room-form.js
// Landing page: open the classroom named in the room form.

// 1. Form elements ----------------------------------------------------------

const form = document.getElementById('room-form');
const roomNameInput = document.getElementById('room-name');

// 2. Navigation -------------------------------------------------------------

function openRoom(event) {
  event.preventDefault();

  const roomName = roomNameInput.value.trim();

  if (!roomName) {
    roomNameInput.focus();
    return;
  }

  window.location.href = '/c/' + roomName;
}

// Listen for submit so Enter and the join button follow the same path.
if (form && roomNameInput) {
  form.addEventListener('submit', openRoom);
}
