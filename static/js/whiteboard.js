// static/js/whiteboard.js
import { createQuickdraw } from "/static/vendor/quickdraw/index.js";

const group = JSON.parse(document.getElementById("galene-group").textContent);
const STORE_KEY = `xroom:wb:${group}`;
const CHUNK = 1800; // Galene caps user-message size: big boards travel in pieces
let forgotten = false;

let board = null;
let owner = false; // true on the browser that presents the board
let ownerId = null; // viewer side: who is presenting (so we can hide when they leave)
let restored = false;
let saveTimer = null;
let sendTimer = null;
let transferSeq = 0;
const incoming = new Map(); // tid -> { n, parts, show, from, t }

const box = () => document.getElementById("whiteboard-container");
const send = (kind, dest, value) => window.sc?.userMessage(kind, dest, value, true);

// ---- persistence: the board must survive the owner's refresh ----
function persist() {
  if (forgotten) return;
  try {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        owner,
        visible: !box().classList.contains("hidden"),
        snap: board?.editor.store.getSnapshot() ?? null,
        t: Date.now(),
      }),
    );
  } catch {}
}
function readPersisted() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || null;
  } catch {
    return null;
  }
}
function schedulePersist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 400);
}
window.whiteboardForget = () => {
  forgotten = true;
  clearTimeout(saveTimer);
  clearTimeout(sendTimer);
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {}
  box().classList.add("hidden");
};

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
    board.editor.store.listen(
      () => {
        schedulePersist();
        if (sendTimer) return;
        sendTimer = setTimeout(() => {
          sendTimer = null;
          broadcastSnapshot("");
        }, 300); // coalesced live updates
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

// ---- snapshot transport: inline when small, chunked when big ----
function broadcastSnapshot(dest, show = false) {
  if (!board) return;
  const snap = board.editor.store.getSnapshot();
  const json = JSON.stringify(snap);
  if (json.length <= CHUNK) {
    send(show ? "whiteboard-show" : "whiteboard-snapshot", dest, snap);
    return;
  }
  const tid = ++transferSeq;
  const n = Math.ceil(json.length / CHUNK);
  send("whiteboard-begin", dest, { tid, n, show });
  for (let i = 0; i < n; i++) {
    send("whiteboard-chunk", dest, { tid, i, s: json.slice(i * CHUNK, (i + 1) * CHUNK) });
  }
  send("whiteboard-end", dest, { tid });
}

// presenter: pencil button
export function toggleWhiteboard() {
  if (box().classList.contains("hidden")) {
    const fresh = !board;
    const p = readPersisted();
    reveal(true);
    // content drawn before a refresh comes back even if the board was hidden
    if (fresh && p?.owner && p.snap) board.editor.store.loadSnapshot(p.snap, "remote");
    persist();
    broadcastSnapshot("", true);
  } else {
    box().classList.add("hidden");
    persist();
    send("whiteboard-hide", "", true);
  }
}
window.whiteboardToggle = toggleWhiteboard;

// someone joined: the presenter sends them the current board
function sendState(userId) {
  if (!owner || box().classList.contains("hidden")) return;
  broadcastSnapshot(userId, true);
}

// owner refreshed: reclaim the board and revive every viewer (early joiners too)
function restore() {
  if (restored || owner) return;
  if (!window.xroomCanPresent?.()) return;
  const p = readPersisted();
  if (!p?.owner || !p.visible) return;
  restored = true;
  reveal(true);
  if (p.snap) board.editor.store.loadSnapshot(p.snap, "remote");
  broadcastSnapshot("", true);
  persist();
}
window.whiteboardRestore = restore;

// the presenting browser disconnected → never leave a dead board on screen
window.whiteboardOwnerLeft = (id) => {
  if (!owner && ownerId && id === ownerId) {
    box().classList.add("hidden");
    ownerId = null;
  }
};

// joiners: messages from the presenter
function remote(kind, value, from) {
  if (owner) return;
  try {
    if (kind === "whiteboard-show") {
      ownerId = from;
      reveal(false);
      if (value && value !== true) board.editor.store.loadSnapshot(value, "remote");
    } else if (kind === "whiteboard-hide") {
      box().classList.add("hidden");
    } else if (kind === "whiteboard-snapshot" && value) {
      if (!board) reveal(false);
      board.editor.store.loadSnapshot(value, "remote");
    } else if (kind === "whiteboard-begin" && value) {
      incoming.set(value.tid, {
        n: value.n,
        parts: new Array(value.n),
        show: value.show,
        from,
        t: Date.now(),
      });
    } else if (kind === "whiteboard-chunk" && value) {
      const tr = incoming.get(value.tid);
      if (tr) tr.parts[value.i] = value.s;
    } else if (kind === "whiteboard-end" && value) {
      const tr = incoming.get(value.tid);
      incoming.delete(value.tid);
      if (!tr || tr.parts.some((p) => p == null)) return; // incomplete → drop
      const snap = JSON.parse(tr.parts.join(""));
      if (tr.show) {
        ownerId = tr.from;
        reveal(false);
      }
      if (!board) reveal(false);
      board.editor.store.loadSnapshot(snap, "remote");
    }
  } catch (err) {
    console.error("[wb] apply failed", kind, err);
  }
  // discard transfers that never finished
  for (const [tid, tr] of incoming) {
    if (Date.now() - tr.t > 15000) incoming.delete(tid);
  }
}

// hand the real handlers to session.js and drain whatever arrived while loading
window.whiteboardReady?.(remote, sendState);
restore(); // permissions may already be here (module loaded late)
window.addEventListener("pagehide", persist); // refresh: flush the latest strokes
