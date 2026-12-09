// static/js/whiteboard.js
import { createQuickdraw } from "/static/vendor/quickdraw/index.js";

let board = null;
let owner = false; // true only on the browser that pressed the pencil
const box = () => document.getElementById("whiteboard-container");

function ensure(asOwner) {
  if (board) return board;
  owner = asOwner;

  board = createQuickdraw({
    container: box(),
    theme: "light",
    grid: "none",
    readonly: !asOwner, // lowercase, that's the real option name
  });
  box().inert = !asOwner; // fallback: viewers can't click or type

  if (asOwner) {
    let timer = null;
    board.editor.store.listen(
      () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          const snap = board.editor.store.getSnapshot();
          console.log("[wb] SEND snapshot size:", JSON.stringify(snap).length);
          window.sc?.userMessage("whiteboard-snapshot", "", snap, true);
        }, 150); // at most ~6 updates per second
      },
      { source: "user" },
    );
  }
  window.whiteboard = board;
  return board;
}

function reveal(asOwner) {
  box().classList.remove("hidden"); // visible first, then create
  ensure(asOwner);
  requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
}

// presenter: pencil button
export function toggleWhiteboard() {
  if (box().classList.contains("hidden")) {
    reveal(true);
    window.sc?.userMessage("whiteboard-show", "", board.editor.store.getSnapshot(), true);
  } else {
    box().classList.add("hidden");
    window.sc?.userMessage("whiteboard-hide", "", true, true);
  }
}

// someone joined: the presenter sends them the current board
window.whiteboardSendState = (userId) => {
  if (!owner || box().classList.contains("hidden")) return;
  window.sc?.userMessage("whiteboard-show", userId, board.editor.store.getSnapshot(), true);
};

// joiners: messages from the presenter
window.whiteboardRemote = (kind, value) => {
  if (owner) return;
  console.log("[wb] RECV", kind, "size:", JSON.stringify(value)?.length);
  try {
    if (kind === "whiteboard-show") {
      reveal(false);
      if (value && value !== true) board.editor.store.loadSnapshot(value, "remote");
    } else if (kind === "whiteboard-hide") {
      box().classList.add("hidden");
    } else if (kind === "whiteboard-diff" && value) {
      board.editor.store.applyDiff(value, "remote");
    } else if (kind === "whiteboard-snapshot" && value) {
      board.editor.store.loadSnapshot(value, "remote");
      console.log(
        "[wb] store size after load:",
        JSON.stringify(board.editor.store.getSnapshot()).length,
      );
    }
  } catch (err) {
    console.error("[wb] apply failed", kind, err);
  }
};
