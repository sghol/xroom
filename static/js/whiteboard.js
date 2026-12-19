// static/js/whiteboard.js
import { createQuickdraw } from "/static/vendor/quickdraw/index.js";

const group = JSON.parse(document.getElementById("galene-group").textContent);
const STORE_KEY = `xroom:wb:${group}`;
const CHUNK = 1800;
const DEFAULT_SIZE = { w: 1280, h: 720 };
let forgotten = false;

let board = null;
let owner = false;
let ownerId = null;
let restored = false;
let saveTimer = null;
let sendTimer = null;
let growTimer = null;
let transferSeq = 0;
const incoming = new Map();

let pageEl = null; // the fitted white sheet Quickdraw lives in (NEVER css-scaled)
let logicalSize = null; // board size in page units; identical for everyone
let boxObserver = null;

const box = () => document.getElementById("whiteboard-container");
const shareArea = () => document.querySelector(".room-share");
const send = (kind, dest, value) => window.sc?.userMessage(kind, dest, value, true);

function containerSize() {
  const b = box();
  return { w: Math.max(1, b.clientWidth), h: Math.max(1, b.clientHeight) };
}

// ---- layout: why the old version drew away from the mouse ----
// Quickdraw maps the pointer with getBoundingClientRect() (which INCLUDES a css
// scale) but draws in clientWidth units (which ignores it), so any css
// transform: scale() shifts every stroke. We never scale with css: the sheet
// is a normal box, and Quickdraw's own camera zooms the board to fit it.
function ensurePage() {
  if (pageEl && pageEl.isConnected) return pageEl;
  const b = box();
  b.style.position = "relative";
  b.style.overflow = "hidden";
  b.style.background = "transparent"; // leftover room = the room's own matte
  pageEl = document.createElement("div");
  pageEl.className = "wb-page";
  pageEl.style.cssText = "position:absolute;left:0;top:0;width:1px;height:1px;background:#fff;";
  b.appendChild(pageEl);
  layoutPage();
  return pageEl;
}

// the largest rectangle of the board's aspect that fits the slot the room gave us
function layoutPage() {
  if (!pageEl) return;
  const b = box();
  const cw = b.clientWidth, ch = b.clientHeight;
  if (cw < 2 || ch < 2) return;
  const P = logicalSize || DEFAULT_SIZE;
  const k = Math.min(cw / P.w, ch / P.h);
  const fw = Math.max(1, Math.floor(P.w * k));
  const fh = Math.max(1, Math.floor(P.h * k));
  const st = pageEl.style;
  const l = Math.floor((cw - fw) / 2) + "px", t = Math.floor((ch - fh) / 2) + "px";
  if (st.left !== l) st.left = l;
  if (st.top !== t) st.top = t;
  if (st.width !== fw + "px") st.width = fw + "px";
  if (st.height !== fh + "px") st.height = fh + "px";
  fitCamera();
}

// camera = exactly the whole board, nothing cut, same picture for everybody
function fitCamera() {
  const ed = board?.editor;
  if (!ed || !pageEl) return;
  const cw = pageEl.clientWidth, ch = pageEl.clientHeight;
  if (cw < 2 || ch < 2) return;
  const P = logicalSize || DEFAULT_SIZE;
  const z = Math.min(cw / P.w, ch / P.h);
  const cam = { x: (cw / z - P.w) / 2, y: (ch / z - P.h) / 2, z };
  const c = ed.camera;
  if (Math.abs(c.x - cam.x) < 1e-4 && Math.abs(c.y - cam.y) < 1e-4 && Math.abs(c.z - cam.z) < 1e-6) return;
  ed.camera = cam;
  ed._afterCamera?.(); // re-render; emits "camera" which lands back here as a no-op
}

function lockCamera() {
  const ed = board.editor;
  ed.setCamera = () => {}; // wheel / pinch / hand tool can no longer move the view
  ed.on("camera", fitCamera); // anything that writes the camera directly (e.g. "fit")
}

function setLogicalSize(size) {
  if (!size || !(size.w > 0 && size.h > 0)) return false;
  const w = Math.round(size.w), h = Math.round(size.h);
  if (logicalSize && logicalSize.w === w && logicalSize.h === h) return false;
  logicalSize = { w, h };
  layoutPage();
  return true;
}

// OPERATOR: the board always has the exact shape of the slot the room gives
// it, so it fills that slot edge to edge. Width stays 1600 units and the height
// follows the slot, so everything already drawn keeps its coordinates. If the
// drawing would no longer fit, the board grows (same shape) rather than cut it.
function ownerFit() {
  if (!owner || !board || box().classList.contains("hidden")) return;
  const c = containerSize();
  if (c.w < 50 || c.h < 50) return;
  let w = DEFAULT_SIZE.w;
  let h = Math.round((w * c.h) / c.w);
  const cb = board.editor.contentBounds?.();
  if (cb) {
    const f = Math.max(1, (cb.x + cb.w + 20) / w, (cb.y + cb.h + 20) / h);
    w = Math.round(w * f);
    h = Math.round(h * f);
  }
  if (setLogicalSize({ w, h })) {
    clearTimeout(growTimer);
    growTimer = setTimeout(() => broadcastSnapshot(""), 250);
  }
}

// Slot size is decided ONLY by room.css (.room-share > * { flex: 1 1 0 }), so the
// whiteboard shares the area equally with files, screen shares, anything else.
const onBoxResize = () => {
  if (owner) ownerFit();
  layoutPage();
};

// ---- persistence ----
function persist() {
  if (forgotten) return;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      owner,
      visible: !box().classList.contains("hidden"),
      snap: board?.editor.store.getSnapshot() ?? null,
      size: logicalSize,
      t: Date.now(),
    }));
  } catch {}
}
function readPersisted() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || null; } catch { return null; }
}
function schedulePersist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 400);
}
window.whiteboardForget = () => {
  forgotten = true;
  clearTimeout(saveTimer);
  clearTimeout(sendTimer);
  clearTimeout(growTimer);
  try { localStorage.removeItem(STORE_KEY); } catch {}
  box().classList.add("hidden");
};

function ensure(asOwner) {
  if (board) return board;
  owner = asOwner;
  if (asOwner) {
    if (!logicalSize) {
      const c = containerSize();
      logicalSize = c.w > 50 && c.h > 50
        ? { w: DEFAULT_SIZE.w, h: Math.round((DEFAULT_SIZE.w * c.h) / c.w) }
        : { ...DEFAULT_SIZE };
    }
  }
  board = createQuickdraw({
    container: ensurePage(),
    theme: "light",
    grid: "none",
    readonly: !asOwner,
  });
  lockCamera();
  // any space around the board (viewer slot of a different shape) is plain paper
  const paper = board.editor.theme.background;
  box().style.background = paper;
  pageEl.style.background = paper;
  fitCamera();
  box().inert = !asOwner;
  if (asOwner) {
    board.editor.store.listen(() => {
      schedulePersist();
      if (sendTimer) return;
      sendTimer = setTimeout(() => { sendTimer = null; ownerFit(); broadcastSnapshot(""); }, 300);
    }, { source: "user" });
  }
  if (!boxObserver) {
    boxObserver = new ResizeObserver(onBoxResize);
    boxObserver.observe(box());
    window.addEventListener("resize", onBoxResize);
  }
  window.whiteboard = board;
  return board;
}

function reveal(asOwner) {
  box().classList.remove("hidden");
  ensure(asOwner);
  onBoxResize();
  requestAnimationFrame(onBoxResize);
}

// ---- transport: logical size travels with every snapshot ----
function broadcastSnapshot(dest, show = false) {
  if (!board) return;
  const size = logicalSize || containerSize();
  const snap = board.editor.store.getSnapshot();
  const json = JSON.stringify(snap);
  if (json.length <= CHUNK) {
    send(show ? "whiteboard-show" : "whiteboard-snapshot", dest, { size, snap });
    return;
  }
  const tid = ++transferSeq;
  const n = Math.ceil(json.length / CHUNK);
  send("whiteboard-begin", dest, { tid, n, show, size });
  for (let i = 0; i < n; i++)
    send("whiteboard-chunk", dest, { tid, i, s: json.slice(i * CHUNK, (i + 1) * CHUNK) });
  send("whiteboard-end", dest, { tid });
}

export function toggleWhiteboard() {
  if (box().classList.contains("hidden")) {
    const fresh = !board;
    const p = readPersisted();
    if (fresh && p?.owner && p.size) setLogicalSize(p.size);
    reveal(true);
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

function sendState(userId) {
  if (!owner || box().classList.contains("hidden")) return;
  broadcastSnapshot(userId, true);
}

function restore() {
  if (restored || owner) return;
  if (!window.xroomCanPresent?.()) return;
  const p = readPersisted();
  if (!p?.owner || !p.visible) return;
  restored = true;
  if (p.size) setLogicalSize(p.size);
  reveal(true);
  if (p.snap) board.editor.store.loadSnapshot(p.snap, "remote");
  broadcastSnapshot("", true);
  persist();
}
window.whiteboardRestore = restore;

window.whiteboardOwnerLeft = (id) => {
  if (!owner && ownerId && id === ownerId) {
    box().classList.add("hidden");
    ownerId = null;
  }
};

function remote(kind, value, from) {
  if (owner) return;
  try {
    if (kind === "whiteboard-show" && value) {
      ownerId = from;
      setLogicalSize(value.size);
      reveal(false);
      if (value.snap) board.editor.store.loadSnapshot(value.snap, "remote");
    } else if (kind === "whiteboard-hide") {
      box().classList.add("hidden");
    } else if (kind === "whiteboard-snapshot" && value) {
      setLogicalSize(value.size);
      if (!board) reveal(false);
      board.editor.store.loadSnapshot(value.snap, "remote");
    } else if (kind === "whiteboard-begin" && value) {
      incoming.set(value.tid, { n: value.n, parts: new Array(value.n), show: value.show, size: value.size, from, t: Date.now() });
    } else if (kind === "whiteboard-chunk" && value) {
      const tr = incoming.get(value.tid);
      if (tr) tr.parts[value.i] = value.s;
    } else if (kind === "whiteboard-end" && value) {
      const tr = incoming.get(value.tid);
      incoming.delete(value.tid);
      if (!tr || tr.parts.some((p) => p == null)) return;
      const snap = JSON.parse(tr.parts.join(""));
      setLogicalSize(tr.size);
      if (tr.show) { ownerId = tr.from; reveal(false); }
      if (!board) reveal(false);
      board.editor.store.loadSnapshot(snap, "remote");
    }
  } catch (err) {
    console.error("[wb] apply failed", kind, err);
  }
  for (const [tid, tr] of incoming) if (Date.now() - tr.t > 15000) incoming.delete(tid);
}

window.whiteboardReady?.(remote, sendState);
restore();
window.addEventListener("pagehide", persist);
