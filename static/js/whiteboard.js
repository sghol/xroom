// static/js/whiteboard.js
import { createQuickdraw } from "/static/vendor/quickdraw/index.js";

let board = null;

export function ensureWhiteboard({ readOnly = false } = {}) {
  const container = document.getElementById("whiteboard-container");
  if (!container || board) return board;

  board = createQuickdraw({
    container,
    theme: "light",
    grid: "none",
    readOnly,
  });

  board.editor.store.listen(
    (diff) => {
      const sc = window.sc;
      if (sc) sc.userMessage("whiteboard-diff", "", diff, true);
    },
    { source: "user" }
  );

  window.whiteboard = board;
  return board;
}

export function destroyWhiteboard() {
  if (board) {
    board.destroy();
    board = null;
  }
}

export function toggleWhiteboard() {
  ensureWhiteboard();                       // create the board if onjoined was too early
  const container = document.getElementById("whiteboard-container");
  if (!container) return;

  const wasHidden = container.classList.contains("hidden");
  container.classList.toggle("hidden", !wasHidden);

  const sc = window.sc;
  if (sc) sc.userMessage(wasHidden ? "whiteboard-show" : "whiteboard-hide", "", true, true);
}

window.ensureWhiteboard = ensureWhiteboard;

