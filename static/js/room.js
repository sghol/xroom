// =============================================================================
//  xroom — static/js/room.js
// =============================================================================
//
//  This is the ONE script that runs when a user opens a room page. It merges
//  three older files into one:
//
//      session.js     — connection, media, users, chat, files, recording, …
//      whiteboard.js  — the shared whiteboard (talks to the Quickdraw library)
//      ui.js          — collapsing the Users / Chat sidebar panels
//
//  room.js is written as an ES module (notice the `import` below), so
//  room.html needs exactly ONE script tag:
//
//      <script type="module" src="/static/js/room.js"></script>
//
//  ── Glossary (this is a video-conference app — a few words repeat a lot) ────
//
//  Galene       the media server. Its client library (protocol.js) exposes a
//               global `ServerConnection` class; everything below goes through
//               its single instance, `sc`.
//  sc           our websocket connection to the server + all WebRTC streams.
//  upstream     a media stream going FROM my browser TO the server
//               (my microphone, my camera, my screen share).
//  downstream   a media stream coming FROM the server TO me (somebody else's
//               microphone / camera / screen share). `stream.source` is the
//               id of the user who sends it.
//  operator/op  the teacher / moderator: has the "op" permission. Sees extra
//               menus (kick, ban, grant mic+mic, recording, close room, …).
//  presenter    a user allowed to send media: permission "present".
//  participant  everyone else: watch, listen, chat, raise hand.
//  grant        an operator toggles "this user may use mic/cam". The result
//               travels as a small JSON object: { mic: bool, cam: bool }.
//  CTRL channel chat messages that start with "@@xroom:" are control messages.
//               Chat is the only broadcast channel Galene gives us for free, so
//               small commands (hand raised, pin a message, switch chat mode,
//               promote a camera, …) travel there and are hidden from the log.
//
//  ── How the file is organised ────────────────────────────────────────────────
//
//    01  Bootstrap — room data, shared state, DOM references
//    02  Shared helpers — toasts, CSRF, fetch, formatting, icons
//    03  Popup menus — ONE shared implementation for every floating menu
//    04  Connection — ServerConnection lifecycle (connect → join → close)
//    05  Incoming streams — remote camera, microphone and screen share
//    06  Speaker — mute everything I hear
//    07  Hand raise
//    08  Screen share (my screen → everyone)
//    09  Camera
//    10  Microphone
//    11  Restore my shares after a page refresh
//    12  Leaving the room — leave menu, "close room", logout
//    13  Users — list, roles, permissions
//    14  Voice activity — who is speaking right now
//    15  User context menu — grant mic/cam, kick, ban
//    16  Chat — messages, history, sending, receiving
//    17  Chat control channel — operator commands travelling inside chat
//    18  Chat message menu — pin / delete a message
//    19  Chat settings — the public-chat toggle
//    20  Mobile sidebar — the slide-up drawer + unread badge
//    21  Files — upload modal, files list, files menu
//    22  Recording — private class recording, recording menu, recordings list
//    23  Presentation — the share area: one slot per shared file + viewers
//    24  Users section menu — lower hands, hide users, export CSV
//    25  Operator room timer
//    26  Promoted cams — operator moves a camera into the share area
//    27  Whiteboard — the shared drawing surface
//    28  Sidebar panels — collapse the Users / Chat panels (formerly ui.js)
//    29  Public bridges — names other scripts / room.html may still call
//
// =============================================================================

// The whiteboard drawing engine. Quickdraw is a small canvas library shipped
// in /static/vendor/quickdraw/. Importing it here (instead of in a separate
// whiteboard.js module) is the only true "module-only" line of this file.
import { createQuickdraw } from "/static/vendor/quickdraw/index.js";

// =============================================================================
// 01. BOOTSTRAP — room data, shared state, DOM references
// =============================================================================

// ── Data that the server embeds into the page ────────────────────────────────
// room.html contains tiny <script type="application/json" id="..."> tags.
// Reading JSON from a tag is safer than inlining JS values: the server escapes
// the text once and we parse it once. `group` is the room name, `token` is the
// one-time entry token, `wsUrl` is the websocket URL of the Galene server.

const group = JSON.parse(document.getElementById("galene-group").textContent);
const token = JSON.parse(document.getElementById("galene-token").textContent);
const wsUrl = JSON.parse(document.getElementById("galene-ws").textContent);
const allowRecording = JSON.parse(document.getElementById("room-allow-recording").textContent);

// Tiny DOM shortcut used all over the file: $("btn-cam") === getElementById.
const $ = (id) => document.getElementById(id);

// ── Room state (the "single source of truth" for this tab) ───────────────────
// These are plain variables: they live as long as the page. When one changes,
// the matching syncXxx()/renderXxx() function is called to update the DOM.

let joined = false; // true once the server says we are really IN the room
let canPresent = false; // my "present" permission (may I send mic/cam/screen?)
let canOp = false; // my "op" permission (am I the teacher/moderator?)
let granted = null; // null = no restriction info (role-based presenters get all tools)
let screenStream = null; // my active screen-share upstream (null = not sharing)
let camStream = null; // my active camera upstream
let micStream = null; // my active microphone upstream
let manualLeave = false; // true when *I* left → do not treat the socket close as a crash
let myHandRaised = false; // is my own hand up?
const handStates = new Map(); // userId → { raised: boolean, time: number }

// Room settings that the server renders into the page and also sends over the
// API. We keep them as mutable state because operators can change them live.
const publicChatEl = document.getElementById("room-public-chat");
const hideUsersEl = document.getElementById("room-hide-users");
let publicChat = publicChatEl ? JSON.parse(publicChatEl.textContent) : false;
let hideUsers = hideUsersEl ? JSON.parse(hideUsersEl.textContent) : false;

// ── DOM references shared by several sections ────────────────────────────────
// One lookup per element, used from many places. Keeping them together makes
// it easy to see which parts of room.html this script touches.

const shareArea = document.querySelector(".room-share"); // the big stage: screen shares, presentations, whiteboard, promoted cams
const camsArea = document.querySelector(".room-cams"); // the small camera grid under the stage
const usersArea = document.querySelector(".room-users"); // sidebar → users panel
const roomEl = document.querySelector(".room"); // the whole page root

const chatLog = document.querySelector(".chat-log"); // sidebar → message list
const chatForm = document.querySelector(".chat-form"); // sidebar → the form at the bottom
const chatInput = document.querySelector(".chat-input"); // … its text field
const chatTo = document.querySelector(".chat-to"); // … its "send to" dropdown (operators)
const pinnedStrip = document.querySelector(".chat-pinned"); // the pinned-messages strip above the log

// The chat panel is the sidebar's other half.
const sideBtn = $("btn-sidebar"); // mobile: opens the sidebar drawer
const unreadDot = sideBtn?.querySelector(".badge-dot") ?? null; // small red dot on that button

// The record button lives in the header. Several sections touch it, so we
// grab it once here; the recording section adds its behaviour.
const recBtn = $("btn-record");

// =============================================================================
// 02. SHARED HELPERS
// =============================================================================

// ── Toasts: tiny notifications at the top of the screen ──────────────────────
// `type` is one of "info" | "success" | "warn" | "error" and only selects the
// colour of the left border (see room.css → .toast--*).

function notify(text, type = "warn") {
  let box = $("toasts");
  if (!box) {
    // The container is created lazily: a room that never notifies does not
    // need an empty <div> in the DOM.
    box = document.createElement("div");
    box.id = "toasts";
    box.setAttribute("role", "status"); // screen readers announce new toasts
    box.setAttribute("aria-live", "polite");
    document.body.appendChild(box);
  }

  // If the same message is already on screen, replace it instead of stacking
  // duplicates (e.g. clicking a disabled button three times).
  [...box.children].forEach((c) => c.textContent === text && c.remove());
  while (box.children.length >= 3) box.firstChild.remove(); // never more than 3

  const toast = document.createElement("div");
  toast.dir = "auto"; // Persian (rtl) and English (ltr) both render correctly
  toast.className = `toast toast--${type}`;
  toast.textContent = text;
  box.appendChild(toast);

  // Animate in on the next frame (the element must be in the DOM first).
  requestAnimationFrame(() => toast.classList.add("is-visible"));

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    toast.classList.remove("is-visible");
    setTimeout(() => toast.remove(), 200); // wait for the css transition
  };
  toast.addEventListener("click", close); // click to dismiss
  setTimeout(close, 5000); // … or wait 5 seconds
}

// ── Small DOM helpers ────────────────────────────────────────────────────────

// Sets both `title` (tooltip) and `aria-label` (screen readers) at once.
// Every icon-only button needs both — repeating the pair 20 times is noise.
function setTitle(el, text) {
  el.title = text;
  el.setAttribute("aria-label", text);
}

// Modals: `<div class="modal" hidden>` blocks. Opening one also locks the page
// scroll (body.modal-open is defined in room.css).
function openModal(el) {
  el.hidden = false;
  document.body.classList.add("modal-open");
}
function closeModal(el) {
  el.hidden = true;
  document.body.classList.remove("modal-open");
}

// Wire the three standard ways to close a modal:
//   1. any button with [data-close] inside it,
//   2. a click on the dark backdrop (the modal element itself),
//   3. the Escape key.
function wireModal(modal) {
  if (!modal) return;
  modal
    .querySelectorAll("[data-close]")
    .forEach((btn) => btn.addEventListener("click", () => closeModal(modal)));
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal(modal); // backdrop click
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.hidden) closeModal(modal);
  });
}

// Downloads a URL (or blob URL) by simulating a click on a hidden <a download>.
function downloadURL(url, filename = "") {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ── CSRF: Django protects POST/JSON endpoints with a cookie token ────────────
// The value lives in a cookie named "csrftoken"; every mutating fetch must
// echo it back in the X-CSRFToken header or the server answers 403.

const csrf = () => document.cookie.match(/csrftoken=([^;]+)/)?.[1];

// POST a JSON request and return the parsed JSON body.
// Returns null when the network failed or the server answered !ok, so callers
// can simply write:  const data = await postJSON(url, body); if (!data) notify(...)
// `body` is optional: used for plain POSTs that carry no JSON (csrf only).
async function postJSON(url, body = undefined) {
  const headers = { "X-CSRFToken": csrf() };
  const init = { method: "POST", headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init).catch(() => null);
  return res && res.ok ? await res.json().catch(() => ({})) : null;
}

// ── Formatting helpers ───────────────────────────────────────────────────────

// 12345 → "12.1 KB". Used for files and recordings lists.
function fmtSize(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ISO date → Persian short date ("۲۴ آبان"). Used in file rows.
function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleDateString("fa-IR", {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

// ISO date → Persian date + time ("۲۴ آبان، ۱۴:۰۵"). Used in file rows.
function fmtDateTime(iso) {
  try {
    return new Date(iso).toLocaleString("fa-IR", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

// Milliseconds → "HH:MM:SS". Used by the recording timer.
function fmtElapsed(ms) {
  const t = Math.floor(ms / 1000);
  const h = String(Math.floor(t / 3600)).padStart(2, "0");
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, "0");
  const s = String(t % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

// "file.pdf" → "pdf" (lower-case, no dot). Used by the upload validation.
function extOf(name) {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

// Latin "0123…" → Persian "۰۱۲۳…" (used by the operator room timer).
const faDigits = (s) => String(s).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[d]);

// The reverse: Persian/Arabic digits → Latin digits. The PDF page box accepts
// both keyboards, so "۱۲" can be typed into an <input> that expects "12".
const latinDigits = (v) =>
  String(v).replace(/[۰-۹٠-٩]/g, (d) => "۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(d) % 10);

// ── SVG icons (loaded centrally from templates/icons/ via Django json_script) ──
const ICONS = JSON.parse(document.getElementById("room-icons").textContent);

const SVG_USER = ICONS.user;
const SVG_MENU = ICONS.menu;
const SVG_CAM = ICONS["cam-on"];
const SVG_MIC = ICONS["mic-on"];
const ICON_PREVIEW = ICONS.preview;
const ICON_PRESENT = ICONS.present;
const ICON_DELETE = ICONS.delete;
const ICON_DOWNLOAD = ICONS.download;
const ICON_PLAY = ICONS.play;
const ICON_LINK = ICONS.link;
const SVG_EXPAND = ICONS.expand;
const SVG_COLLAPSE = ICONS.collapse;
const SVG_COMPRESS = ICONS.compress;
const SVG_STOP_PRESENT =
  ICONS["stop-present"] ||
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5"/><path d="M5.5 13.75h5"/><path d="M8 11v2.75"/><path d="M6.25 5.25l3.5 3M9.75 5.25l-3.5 3"/></svg>';
const SVG_PENCIL = ICONS.pencil;
const SVG_UNDO = ICONS.undo;
const SVG_CHEVRON_LEFT = ICONS["chevron-left"];
const SVG_CHEVRON_RIGHT = ICONS["chevron-right"];
const SVG_MINUS = ICONS.minus;
const SVG_PLUS = ICONS.plus;
const SVG_KICK = ICONS.kick;
// Dropdown-menu glyphs (all optional-chained so a missing icon never breaks a menu).
const SVG_LEAVE = ICONS.leave;
const SVG_HAND = ICONS.hand;
const SVG_UPLOAD = ICONS.upload;
const SVG_FOLDER = ICONS.folder;
const SVG_RECORD = ICONS.record;
const SVG_STOP = ICONS.stop;
const SVG_POWER = ICONS.power;
const SVG_BAN = ICONS.ban;
const SVG_PIN = ICONS.pin;
const SVG_CHAT = ICONS.chat;
const SVG_FILM = ICONS.film;
const SVG_USERS = ICONS.users;

// =============================================================================
// 03. POPUP MENUS — one shared implementation for every floating menu
// =============================================================================
//
// The room has SEVEN dropdown menus (leave, user, chat-message, files, record,
// users-section, chat-settings). Every one of them is the same thing:
//
//   • a <div class="user-menu"> appended to <body> (so it is never clipped by
//     a parent with overflow:hidden),
//   • opened by a button, closed by clicking outside / Escape / clicking the
//     button again,
//   • positioned just below the button, flipping above it when it would
//     overflow the bottom of the viewport.
//
// Doing that seven times by hand produced ~350 lines of copy-paste. Instead we
// implement it once:
//
//   const menu = createPopupMenu("files-menu");   // create a controller
//   menu.open(button, (m) => { m.appendChild(createMenuItem(...)); });
//   menu.close();
//
// A single document-level click/keydown listener below closes whichever menu
// is open, so individual menus no longer need their own listeners.

const MENU_MARGIN = 6; // px between the trigger button and the menu

// Places `menu` just under `anchor`, flipping to the other side when it would
// stick out of the viewport. (The menu must already be in the DOM so that it
// has a measurable size.)
function positionMenu(menu, anchor) {
  const r = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();

  let top = r.bottom + MENU_MARGIN;
  let left = r.left;

  if (left + mr.width > innerWidth - MENU_MARGIN) left = r.right - mr.width; // too far right → align right edges
  if (left < MENU_MARGIN) left = MENU_MARGIN;
  if (top + mr.height > innerHeight - MENU_MARGIN) top = r.top - mr.height - MENU_MARGIN; // too low → flip above
  if (top < MENU_MARGIN) top = MENU_MARGIN;

  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  // point the ::before notch at the trigger button's centre
  menu.classList.toggle("above", top === r.top - mr.height - MENU_MARGIN);
  const cx = r.left + r.width / 2 - left;
  menu.style.setProperty("--caret-x", `${Math.min(Math.max(cx, 14), mr.width - 14)}px`);
}

// Every currently open menu registers itself here, so the two global listeners
// at the bottom of this section can close them all.
const openPopups = new Set();

// Creates a controller for one menu. `className` is added next to
// `.user-menu` for menu-specific styling (e.g. "files-menu" → wider menu).
function createPopupMenu(className = "") {
  let menuEl = null; // the <div> while open, otherwise null
  let trigger = null; // the button that opened it (focus returns here)

  function close({ restoreFocus = false } = {}) {
    if (!menuEl) return;
    menuEl.remove();
    menuEl = null;

    const btn = trigger;
    trigger = null;
    if (btn) {
      btn.setAttribute("aria-expanded", "false");
      if (restoreFocus) btn.focus(); // Escape should put the keyboard back
    }
    openPopups.delete(controller);
  }

  // Open the menu anchored at `btn`. `build(menuEl)` fills it with items.
  // Clicking the same button twice toggles the menu closed (same as before).
  function open(btn, build) {
    if (trigger === btn) {
      close();
      return null;
    }
    close();

    const el = document.createElement("div");
    el.className = className ? `user-menu ${className}` : "user-menu";
    el.setAttribute("role", "menu");
    build(el);
    document.body.appendChild(el);
    positionMenu(el, btn); // measure AFTER the content exists

    menuEl = el;
    trigger = btn;
    btn.setAttribute("aria-expanded", "true");
    openPopups.add(controller);
    return el;
  }

  // Close when a click lands outside both the menu and its trigger button.
  function closeIfOutside(target) {
    if (!menuEl) return;
    if (menuEl.contains(target)) return;
    if (trigger && trigger.contains(target)) return;
    close();
  }

  // The users list is re-rendered from scratch while a user menu is open; the
  // old button disappears and a new one takes its place. Point the controller
  // at the new button so Escape / outside clicks still work.
  function retarget(btn) {
    trigger = btn;
    btn.setAttribute("aria-expanded", "true");
  }

  const controller = {
    open,
    close,
    closeIfOutside,
    retarget,
    get el() {
      return menuEl;
    },
    get trigger() {
      return trigger;
    },
    get isOpen() {
      return !!menuEl;
    },
  };
  return controller;
}

// ── Building blocks used inside menus ────────────────────────────────────────

// A simple clickable row: <div class="user-menu-item">label</div>.
// `danger: true` paints it red (kick / ban / delete / close-room); `icon` is
// an optional SVG string rendered before the label.
function createMenuItem(label, { danger = false, icon = null, onClick = null } = {}) {
  const item = document.createElement("div");
  item.className = "user-menu-item" + (danger ? " danger" : "");
  item.setAttribute("role", "menuitem");

  if (icon) {
    const wrap = document.createElement("span");
    wrap.innerHTML = icon;
    item.append(wrap.firstChild, document.createTextNode(label));
  } else {
    item.appendChild(document.createTextNode(label));
  }

  if (onClick) item.addEventListener("click", onClick);
  return item;
}

// A checkbox row: <label class="user-menu-item"><input type=checkbox> label</label>.
// `onChange(checked)` fires whenever the box is toggled. The aria-checked
// attribute is kept in sync because role=menuitemcheckbox needs it.
function createCheckboxMenuItem(label, checked, onChange, icon = null) {
  const item = document.createElement("label");
  item.className = "user-menu-item";
  item.setAttribute("role", "menuitemcheckbox");
  item.setAttribute("aria-checked", String(checked));

  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = checked;
  cb.addEventListener("change", () => {
    item.setAttribute("aria-checked", String(cb.checked));
    onChange(cb.checked);
  });

  const text = document.createElement("span");
  text.textContent = label;

  // [checkbox] [optional icon] [label] — mirrors the cam/mic permission rows.
  const nodes = [cb];
  if (icon) {
    const wrap = document.createElement("span");
    wrap.innerHTML = icon;
    if (wrap.firstChild) nodes.push(wrap.firstChild);
  }
  nodes.push(text);
  item.append(...nodes);
  return item;
}

// Thin divider line between groups of menu items.
function createMenuSeparator() {
  const sep = document.createElement("div");
  sep.className = "user-menu-sep";
  return sep;
}

// ── Global dismissal: one click listener + one Escape listener for ALL menus ─

document.addEventListener("click", (e) => {
  for (const popup of [...openPopups]) popup.closeIfOutside(e.target);
});

// Shared-media autoplay unlock. A participant's <video>/<audio> is driven by
// socket messages, so its play() is NOT inside a user gesture; browsers only
// allow that while muted. Viewer elements therefore start muted and play in
// sync immediately. The first real interaction with the page flips
// `mediaGesture` and restores sound on the shared player(s). This is scoped to
// [data-sync-viewer] so camera/screen-share streams and the operator's own
// element are never touched, and we never resume something the operator paused.
let mediaGesture = false;
function unlockSharedMedia() {
  // Any interaction counts as the autoplay gesture for future play() calls.
  mediaGesture = true;
  // Re-scan on EVERY gesture (no early return): a player may be added after
  // the participant's first click, and it still needs unmuting on a later one.
  document
    .querySelectorAll("video[data-sync-viewer], audio[data-sync-viewer]")
    .forEach((el) => {
      if (!el.muted) return; // already sound-enabled
      el.muted = false;
      // Only resume when the operator's synced state says it should be playing.
      if (el.dataset.wantPaused === "0" && el.paused) {
        el.play().catch(() => {
          el.muted = true; // sound still blocked → keep the picture moving muted
          el.play().catch(() => {});
        });
      }
    });
}
document.addEventListener("pointerdown", unlockSharedMedia);
document.addEventListener("keydown", unlockSharedMedia);

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  for (const popup of [...openPopups]) popup.close({ restoreFocus: true });
});

// The control-channel prefix. Any chat message starting with this string is a
// command, not text for humans — see section 17 (chat control channel).
const CTRL = "@@xroom:";

// =============================================================================
// 04. CONNECTION — the Galene ServerConnection lifecycle
// =============================================================================
//
// ServerConnection (from /static/js/protocol.js, loaded by room.html before
// this module) is the client half of the Galene protocol:
//
//   • sc.connect(url)   opens the websocket.
//   • on connected  →   sc.join(group, "user", { type:"token", token })
//                       says "put me in this room".
//   • the server answers with "joined" → onjoined(kind, group, permissions).
//   • sc.newUpStream() creates an UPSTREAM: we add MediaStreamTracks to it and
//     WebRTC negotiates the rest (SDP offer/answer, ICE candidates, …).
//   • every remote stream the server forwards arrives in ondownstream.
//   • sc.chat(kind, dest, text) sends a chat message (dest "" = everyone).
//   • sc.userMessage(kind, dest, value, noecho) sends an application message
//     that is NOT kept in the chat history.
//   • sc.send({...}) sends a raw protocol message (rarely needed here).

const sc = new ServerConnection();
window.sc = sc; // handy in the browser console while debugging a room

// The callbacks we assign below — here is the whole map at a glance:
//   sc.onconnected   websocket is open → join the group with our token
//   sc.onjoined      join / change / leave → we learn our permissions here
//   sc.onclose       the connection dropped (and we did not leave ourselves)
//   sc.onuser        a user joined / changed / left the room
//   sc.ondownstream  a new remote stream appeared (camera, mic, screenshare)
//   sc.onusermessage application messages (presentations, whiteboard)

sc.onconnected = function () {
  // The websocket handshake is done. `join` asks to enter the room using the
  // one-time token embedded in room.html (never a raw password in the page).
  this.join(group, "user", { type: "token", token: token });
};

sc.onjoined = function (kind, g, perms) {
  if (kind === "join" || kind === "change") {
    joined = true;
    if (kind === "join") {
      // Ask the server to forward everyone's audio + video + screen shares.
      // The "" key means the default stream (mic/camera); "screenshare" is a
      // separate label Galene uses for screen shares.
      sc.request({ "": ["audio", "video"], screenshare: ["audio", "video"] });
    }
    if (!roomTimerSynced) startOpTimer(); // sync the operator timer (no-op for participants)
    if (canOp && opTimer.start) broadcastOpTimer();
  } else {
    joined = false;
  }
};

sc.onclose = function (code, reason) {
  const wasInRoom = joined;
  joined = false;
  console.warn("connection closed:", code, reason);
  if (manualLeave || !wasInRoom) return;

  // A dropped connection (network hiccup, server restart…) is NOT a logout.
  // Stop any private recording cleanly, then reload the page: the room URL +
  // token let us walk straight back in. `manualLeave` guards this branch
  // because onclose also fires when *we* close the socket on purpose.
  stopPrivateRecording().finally(() => setTimeout(() => location.reload(), 1500));
};

// Closing or refreshing the tab must not look like a dropped connection.
window.addEventListener("pagehide", () => {
  manualLeave = true;
});

// ── Application messages: present-* and whiteboard-* ─────────────────────────
//
// sc.userMessage(kind, dest, value, true) sends a message that never appears
// in the chat log. We use it for the two features that push structured data:
//   present-*     — which file is being presented and its scroll/zoom state
//   whiteboard-*  — whiteboard snapshots (possibly split into chunks)
//
// The protocol calls onusermessage(id, dest, username, time, privileged,
// kind, error, value). We collect the trailing arguments into `rest` and take
// the last one, so the payload is the same whatever the protocol version.

sc.onusermessage = function (id, dest, username, time, privileged, kind, ...rest) {
  if (id === sc.id) return; // the server echoes my own messages back; ignore them
  const value = rest[rest.length - 1];

  // ---- presentation messages: only an operator may drive the stage ----
  if (kind?.startsWith("present-")) {
    const u = users.get(id);
    // unknown sender = their user record hasn't arrived yet (join race) → accept
    if (u && !u.permissions.includes("op")) return;
    if (kind === "present-sync") applyPresentSync(value);
    else handlePresentMessage(kind, value);
    return;
  }

  // ---- whiteboard messages: operators AND presenters may draw ----
  if (!kind?.startsWith("whiteboard-")) return;
  const u = users.get(id);
  if (u && !u.permissions.includes("op") && !u.permissions.includes("present")) return;
  whiteboardRemote(kind, value, id);
};

// A user joined: hand the newcomer everything they missed (the whiteboard
// drawing, the presented files, the operator timer, promoted cams).
sc.onuser = function (id, kind) {
  if (kind !== "add" || id === sc.id) return;
  sendWhiteboardState(id); // my whiteboard snapshot, if I own the board
  if (canOp) {
    announceSlots(id); // every file I am presenting
    if (opTimer.start) sc.chat("", id, `${CTRL}optimer:${opTimer.start}`);
    for (const sid of promotedCams) sc.chat("", id, `${CTRL}campromote:${sid}`);
  }
};

// Finally open the socket. This runs BEFORE the sections below attach their
// `sc.socket.addEventListener("message", …)` listeners — and that is fine:
// connect() creates the WebSocket synchronously, and the server cannot send
// anything until this whole module has finished evaluating.

sc.connect(wsUrl);

// =============================================================================
// 05. INCOMING STREAMS — remote camera, microphone and screen share
// =============================================================================
//
// Galene calls sc.ondownstream(stream) once for every remote stream. A stream
// carries ONE sender's media; `stream.label` says what it is: "camera",
// "microphone" or "screenshare".
//
//   stream.onclose      the stream ended (sender stopped it, or left the room)
//   stream.ondowntrack  a track inside the stream became available
//
// For every stream we create one <video> or <audio> element with the id
// "v-<streamId>", attach the MediaStream to it via `srcObject` and let the
// browser play it. Camera streams are wrapped in a ".cam-tile" so the operator
// can "promote" them into the share area (section 26).

const incomingAudio = new Set(); // all downstreams that can carry sound (recording mix)

// Build the element that plays one downstream stream.
function createRemoteMediaEl(stream) {
  const isAudio = stream.label === "microphone";
  const el = document.createElement(isAudio ? "audio" : "video");
  el.id = "v-" + stream.id; // the handle used everywhere to find "this stream's element"
  el.autoplay = true;
  el.muted = speakerMuted; // follow the "speaker" button (section 06)
  if (!isAudio) {
    el.playsInline = true; // iOS: stay inline instead of going fullscreen
    el.controls = stream.label !== "camera"; // a screen share gets native controls
  }
  return el;
}

sc.ondownstream = function (stream) {
  stream.onclose = function () {
    incomingAudio.delete(stream);
    syncRecordingAudio(); // drop its audio from the recording mix
    untrackUserMedia(stream); // refresh the users list (cam/mic icons)
    const tile = document.getElementById("t-" + stream.id);
    if (tile)
      tile.remove(); // camera tile
    else document.getElementById("v-" + stream.id)?.remove(); // screen share / audio element
    promotedCams.delete(stream.id); // forget it if it was promoted
    updatePromotedCamsLayout();
    syncCams();
  };

  stream.ondowntrack = function () {
    incomingAudio.add(stream);
    syncRecordingAudio();
    trackUserMedia(stream); // remember who has a camera / microphone on

    let el = document.getElementById("v-" + stream.id);
    if (!el) {
      el = createRemoteMediaEl(stream);
      if (stream.label === "camera") {
        // A camera → wrap it in a tile (the promote button lives inside).
        const tile = createCamTile(stream.id, el);
        const target = promotedCams.has(stream.id) ? ensurePromotedCamsEl() : camsArea;
        target.appendChild(tile);
        updatePromotedCamsLayout();
      } else if (stream.label === "microphone") {
        // Audio only: the element is invisible but must exist in the page.
        document.body.appendChild(el);
      } else {
        // A screen share → goes into the share area (the big stage).
        shareArea.appendChild(el);
      }
      syncCams(); // hide the cam grid when it has no children
    }

    el.srcObject = stream.stream;
    el.play().catch(() => {}); // autoplay may be refused until a user gesture
  };
};

// =============================================================================
// 06. SPEAKER — mute everything I hear
// =============================================================================
//
// The button does not touch the server: every remote <audio>/<video> element
// is simply muted locally. My own previews ("v-local-…") stay muted anyway,
// otherwise I would hear myself.

let speakerMuted = false;
const spkBtn = $("btn-speaker");

function applySpeakerState() {
  document.querySelectorAll('audio[id^="v-"], video[id^="v-"]').forEach((el) => {
    if (el.id.startsWith("v-local")) return; // my own previews stay muted, or I'd get echo
    el.muted = speakerMuted;
    if (!speakerMuted) el.play().catch(() => {}); // un-muting may need a play() nudge
  });
  spkBtn.classList.toggle("active", !speakerMuted); // active = sound on
  setTitle(spkBtn, speakerMuted ? "فعال‌سازی صدا" : "قطع صدا");
}

spkBtn.addEventListener("click", () => {
  speakerMuted = !speakerMuted;
  applySpeakerState();
});

applySpeakerState(); // initial state: sound on → button starts "active"

// =============================================================================
// 07. HAND RAISE
// =============================================================================
//
// A participant clicks "raise hand": the state is broadcast over the CTRL
// channel as `hand:1` (+ timestamp). Operators see raised hands sorted to the
// top of the users list (see section 13); the operator menu can lower all
// hands at once (`hand-down-all`, section 24).

const handBtn = $("btn-hand");

function syncHandBtn() {
  if (!handBtn) return;
  handBtn.classList.toggle("active", myHandRaised);
  setTitle(handBtn, myHandRaised ? "پایین آوردن دست" : "بالا بردن دست");
}

// raised=true → my hand is up. `broadcast:false` is used when the state comes
// from somewhere else (e.g. an operator granted me mic/cam: hand goes down
// locally without sending another message).
function setMyHand(raised, { broadcast = true } = {}) {
  myHandRaised = raised;
  if (raised) handStates.set(sc.id, { raised: true, time: Date.now() });
  else handStates.delete(sc.id);
  syncHandBtn();
  if (broadcast && joined) sc.chat("", "", `${CTRL}hand:${raised ? 1 : 0}`);
  renderUsers();
}

if (handBtn) {
  syncHandBtn();
  handBtn.addEventListener("click", () => {
    if (!joined) return notify("هنوز به اتاق وصل نشده‌اید");
    setMyHand(!myHandRaised);
  });
}

// =============================================================================
// 08. SCREEN SHARE — my screen → everyone
// =============================================================================
//
// Sharing happens in two layers:
//   1. getDisplayMedia() gives me a MediaStream containing my screen or window
//      (the browser shows its own picker; the user always consents).
//   2. sc.newUpStream() creates the upstream WebRTC connection and we attach
//      the video track to it. Galene forwards it to every participant.
//
// Whatever I am sharing is remembered in sessionStorage ("share intent") so a
// page refresh can offer to bring it back (section 11).

// What I was sharing before a refresh: { screen: bool, cam: bool, mic: bool }
const shareKey = `xroom:share:${group}`;

function saveShareIntent() {
  try {
    sessionStorage.setItem(
      shareKey,
      JSON.stringify({ screen: !!screenStream, cam: !!camStream, mic: !!micStream }),
    );
  } catch {}
  // sessionStorage (not localStorage): the intent only matters for this tab,
  // which is exactly what survives a refresh.
}

function readShareIntent() {
  try {
    return JSON.parse(sessionStorage.getItem(shareKey)) || {};
  } catch {
    return {};
  }
}

function clearShareIntent() {
  try {
    sessionStorage.removeItem(shareKey);
  } catch {}
}

// A small floating preview of what I am sharing, with a stop button.
// (A monitor share is NOT previewed: showing the whole screen inside the page
// would create a hall-of-mirrors effect.)
function showScreenPreview(media) {
  const track = media.getVideoTracks()[0];
  const surface = track.getSettings().displaySurface; // "monitor", "window", "browser", or undefined
  const box = document.createElement("div");
  box.id = "v-local-screen";
  box.className = "local-screen";

  if (surface !== "monitor") {
    const video = document.createElement("video");
    video.autoplay = true;
    video.muted = true; // no echo
    video.playsInline = true;
    video.srcObject = media;
    box.appendChild(video);
  }

  const bar = document.createElement("div");
  bar.className = "local-screen-bar";
  const msg = document.createElement("span");
  msg.textContent = "در حال اشتراک‌گذاری صفحه";
  bar.appendChild(msg);

  const stop = document.createElement("button");
  stop.className = "btn btn-sm btn-danger";
  stop.textContent = "توقف";
  stop.addEventListener("click", stopScreenShare);
  bar.appendChild(stop);

  box.appendChild(bar);
  shareArea.prepend(box);
}

// Stop my screen share (also called when the browser's own "stop sharing"
// button ends the track, and by the leave / close-room flows).
function stopScreenShare() {
  if (screenStream) {
    screenStream.close(); // closes the WebRTC connection and stops tracks
    screenStream = null;
  }
  $("btn-screen").classList.remove("active");
  $("v-local-screen")?.remove();
  saveShareIntent();
}

async function startScreenShare() {
  if (!joined) {
    notify("هنوز به اتاق وصل نشده‌اید");
    return false;
  }
  if (!canPresent) {
    notify("اجازه ارسال تصویر یا صدا ندارید");
    return false;
  }
  if (screenStream) return true; // already sharing

  let media = null;
  let up = null;
  try {
    // If a private recording is capturing a display, prefer sharing THAT
    // screen (avoids capturing a second screen by mistake) — but ask first.
    const privateDisplay = privateRec?.display;
    if (privateDisplay && !confirm("صفحه‌ای که در حال ضبط است برای همه نمایش داده شود؟"))
      return false;

    media = await captureDisplay(privateDisplay);

    // The user may have left, lost permission, or started sharing twice while
    // the (async) picker was open. Check again before wiring anything up.
    if (!joined || !canPresent || screenStream) {
      media.getTracks().forEach((t) => t.stop());
      return false;
    }

    up = sc.newUpStream(); // our WebRTC connection to the server
    up.label = "screenshare"; // Galene's label for screen shares
    up.stream = media;
    media.getTracks().forEach((track) => {
      if (up.labels) up.labels[track.id] = track.kind; // track id → "video"/"audio"
      up.pc.addTrack(track, media); // adding a track triggers the SDP negotiation
    });

    up.onclose = () => {
      media.getTracks().forEach((t) => t.stop());
      if (screenStream !== up) return; // replaced by a newer share: do nothing
      screenStream = null;
      $("btn-screen").classList.remove("active");
      $("v-local-screen")?.remove();
      saveShareIntent();
    };

    // Chrome/Firefox have their own "Stop sharing" bar; its button ends the
    // video track → we treat that as "stop the whole share".
    media.getVideoTracks()[0].onended = stopScreenShare;

    screenStream = up;
    showScreenPreview(media);
    $("btn-screen").classList.add("active");
    saveShareIntent();
    return true;
  } catch (err) {
    // NotAllowedError also happens when the user simply cancels the picker.
    if (err.name === "NotAllowedError") console.info("screen share cancelled");
    else console.error("Screen share failed:", err);
    media?.getTracks().forEach((t) => t.stop());
    try {
      up?.close();
    } catch (_) {}
    return false;
  }
}

$("btn-screen").addEventListener("click", () => {
  if (screenStream)
    stopScreenShare(); // second click stops sharing
  else startScreenShare();
});

// `captureDisplay` is shared by screen sharing AND private recording:
// - if an existing display capture is live, clone its video track (the browser
//   only allows ONE picker per page load; cloning reuses the same consent),
// - otherwise ask the browser with getDisplayMedia.
// `profile` (optional) applies the recording's resolution/fps limits.
async function captureDisplay(existing, profile = null) {
  const track = existing?.getVideoTracks()[0];
  if (track?.readyState === "live") {
    const clone = track.clone();
    // Do not carry the recorder's caps into a subsequent classroom share.
    if (!profile) {
      try {
        await clone.applyConstraints({});
      } catch (err) {
        console.warn("Share retained capture constraints", err);
      }
    }
    return new MediaStream([clone]);
  }
  const video = profile ? recordingLimits(profile, false) : true;
  return navigator.mediaDevices.getDisplayMedia({ video, audio: false });
}

// =============================================================================
// 09. CAMERA
// =============================================================================
//
// getUserMedia({video}) → an upstream labelled "camera". My own preview is a
// muted <video id="v-local-cam"> wrapped in the same .cam-tile as remote
// cameras, so it looks identical (and the operator may promote it too).

// The cam grid hides itself when empty (room.css sizes it when visible).
function syncCams() {
  camsArea.hidden = camsArea.children.length === 0;
}

function stopCamera() {
  if (camStream) {
    camStream.close();
    camStream = null;
  }
  $("v-local-cam")?.remove();
  $("btn-cam").classList.remove("active");
  saveShareIntent();
}

async function startCamera() {
  if (!joined || !canPresent || camStream) return !!camStream;

  let media = null;
  let up = null;
  try {
    media = await navigator.mediaDevices.getUserMedia({
      // 640×480 @ 24 fps is plenty for a talking-head tile and keeps the
      // upload light. "ideal" = the browser may pick something close.
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } },
      audio: false,
    });

    up = sc.newUpStream();
    up.label = "camera";
    up.stream = media;
    media.getTracks().forEach((track) => {
      if (up.labels) up.labels[track.id] = track.kind;
      up.pc.addTrack(track, media);
    });

    // Use the upstream id if available, otherwise fall back to a local id.
    // (The tile id "t-<streamId>" must match what ondowntrack/onclose use.)
    const streamId = up.id || `selfcam-${sc.id}`;

    up.onclose = () => {
      media.getTracks().forEach((t) => t.stop());
      camStream = null;
      document.getElementById("t-" + streamId)?.remove();
      promotedCams.delete(streamId);
      updatePromotedCamsLayout();
      $("btn-cam").classList.remove("active");
      saveShareIntent();
    };

    // Wrap the local preview in a tile, exactly like remote cams.
    const preview = document.createElement("video");
    preview.id = "v-local-cam";
    preview.autoplay = true;
    preview.muted = true; // never play my own mic back (echo)
    preview.playsInline = true;
    preview.srcObject = media;

    const tile = createCamTile(streamId, preview);
    const target = promotedCams.has(streamId) ? ensurePromotedCamsEl() : camsArea;
    target.appendChild(tile);
    syncCams();
    updatePromotedCamsLayout();

    camStream = up;
    $("btn-cam").classList.add("active");
    saveShareIntent();
    return true;
  } catch (err) {
    console.error("Camera failed:", err);
    notify("دوربین: " + err.name); // NotAllowedError / NotFoundError / …
    media?.getTracks().forEach((t) => t.stop());
    try {
      up?.close();
    } catch (_) {}
    return false;
  }
}

$("btn-cam").addEventListener("click", () => {
  if (camStream)
    stopCamera(); // second click turns it off
  else startCamera();
});

// =============================================================================
// 10. MICROPHONE
// =============================================================================
//
// Same pattern as the camera; the upstream is labelled "microphone".
// echoCancellation / noiseSuppression / autoGainControl are the usual "make
// a laptop mic sound acceptable" switches.

function stopMic() {
  if (micStream) {
    micStream.close();
    micStream = null;
  }
  $("btn-mic").classList.remove("active");
  saveShareIntent();
}

async function startMic() {
  if (!joined || !canPresent || micStream) return !!micStream;

  let media = null;
  let up = null;
  try {
    media = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });

    up = sc.newUpStream();
    up.label = "microphone";
    up.stream = media;
    media.getTracks().forEach((track) => {
      if (up.labels) up.labels[track.id] = track.kind;
      up.pc.addTrack(track, media);
    });

    up.onclose = () => {
      media.getTracks().forEach((t) => t.stop()); // releases the microphone (the OS light goes off)
      micStream = null;
      syncRecordingAudio(); // recompute the recording mix without this mic
      $("btn-mic").classList.remove("active");
      saveShareIntent();
    };

    micStream = up;
    syncRecordingAudio();
    $("btn-mic").classList.add("active");
    saveShareIntent();
    return true;
  } catch (err) {
    console.error("Mic failed:", err); // NotAllowedError = blocked, NotFoundError = no microphone
    media?.getTracks().forEach((t) => t.stop());
    try {
      up?.close();
    } catch (_) {}
    return false;
  }
}

$("btn-mic").addEventListener("click", () => {
  if (micStream)
    stopMic(); // second click turns it off
  else startMic();
});

// ── Which tools am I allowed to see? ─────────────────────────────────────────
// Called when permissions change (joined message, grant message):
//  • presenters (role-based, granted === null) get mic/cam/screen;
//  • users who received an explicit grant get only what was granted;
//  • participants get none of them (only the hand-raise button).
// "hidden" is used instead of removing: the buttons stay in the DOM.
function applyTools() {
  const mic = canPresent && (granted ? granted.mic : true);
  const cam = canPresent && (granted ? granted.cam : true);
  const screen = canPresent && !granted && !!navigator.mediaDevices?.getDisplayMedia;

  $("btn-mic").hidden = !mic;
  $("btn-cam").hidden = !cam;
  $("btn-screen").hidden = !screen;
  $("btn-whiteboard").hidden = !canPresent || !!granted;
  $("btn-files").hidden = !canPresent || !!granted;

  const hand = $("btn-hand");
  if (hand) hand.hidden = canPresent && !granted;

  // A revoked permission must also switch OFF what is currently running.
  if (!mic) stopMic();
  if (!cam) stopCamera();
  if (!screen) stopScreenShare();
}

// =============================================================================
// 11. RESTORE MY SHARES AFTER A PAGE REFRESH
// =============================================================================
//
// A refresh kills every MediaStream. The "share intent" remembers what I was
// sending so we can bring it back:
//   • camera / microphone: permissions are already granted → restart silently.
//   • screen share: the browser REQUIRES a fresh user gesture for
//     getDisplayMedia, so we show a small banner with a "resume" button.
// Called from the "joined" socket message below once permissions are known.

let shareRestoreDone = false;
let resumeBar = null;

function hideResumeBar() {
  resumeBar?.remove();
  resumeBar = null;
}

function showResumeBar() {
  if (resumeBar) return;
  resumeBar = document.createElement("div");
  resumeBar.className = "resume-bar";
  resumeBar.dir = "rtl";

  const msg = document.createElement("span");
  msg.textContent = "اشتراک صفحه پس از بازآوری صفحه قطع شد.";

  const go = document.createElement("button");
  go.type = "button";
  go.className = "resume-bar__go";
  go.textContent = "ادامه اشتراک صفحه";

  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "resume-bar__dismiss";
  dismiss.textContent = "×";
  dismiss.setAttribute("aria-label", "بستن");

  go.addEventListener("click", async () => {
    go.disabled = true;
    const ok = await startScreenShare(); // the one gesture the browser demands
    if (ok) hideResumeBar();
    else go.disabled = false; // cancelled the picker → keep the offer open
  });

  dismiss.addEventListener("click", () => {
    const i = readShareIntent();
    i.screen = false;
    try {
      sessionStorage.setItem(shareKey, JSON.stringify(i));
    } catch {}
    hideResumeBar();
  });

  resumeBar.append(msg, go, dismiss);
  document.body.appendChild(resumeBar);
}

function restoreAfterRefresh() {
  if (shareRestoreDone || !joined || !canPresent) return;
  shareRestoreDone = true;
  const intent = readShareIntent();
  if (intent.screen && !screenStream) showResumeBar();
  if (intent.cam && !camStream) startCamera();
  if (intent.mic && !micStream) startMic();
  whiteboardRestore(); // bring the whiteboard back if we were showing it
}

// =============================================================================
// 12. LEAVING THE ROOM — leave menu, "close room", logout
// =============================================================================
//
// The header button opens a small menu:
//   • "خروج"      – everyone: close everything and go back to the /c/ page.
//   • "بستن اتاق" – operators: wipe the room (chat, files, presentations…),
//                   kick everybody, then leave too.

const leaveBtn = $("room-menu");
const leaveMenu = createPopupMenu("leave-menu");

// Leave the room: stop everything locally, tell the server we are closing the
// socket, flush the token through /logout/ (the server invalidates it), then
// land on the room's public page.
async function doLeave() {
  manualLeave = true; // socket close is intentional → no auto-reload
  clearShareIntent();
  whiteboardForget(); // wipe the saved whiteboard state
  forgetPresent(); // …and the saved presentation state
  forgetAnnots(); // …and any cached PDF/image markup
  await stopPrivateRecording(); // must finish its upload bookkeeping first
  stopScreenShare();
  stopCamera();
  stopMic();
  sc.close();
  try {
    await fetch(`/r/${group}/logout/`, {
      method: "POST",
      headers: { "X-CSRFToken": csrf() },
    });
  } finally {
    window.location.href = `/c/${group}/`;
  }
}

// The operator "close room" flow, extracted so the menu code stays readable.
async function closeRoom() {
  await stopPrivateRecording();

  // 1. ask the server to close the room (this also deletes the chat history)
  try {
    const res = await fetch(`/r/${group}/close/`, {
      method: "POST",
      headers: { "X-CSRFToken": csrf() },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error("close room failed:", res.status, body);
      notify("خطا در بستن اتاق — پیام‌ها حذف نشدند", "error");
      return;
    }
  } catch (err) {
    console.error("close room failed:", err);
    return;
  }

  // 2. stop the operator timer everywhere
  clearOpTimerStart();
  broadcastOpTimerStop();
  stopOpTimer();

  // 3. tell every participant to drop their presentations (broadcasts present-stop)
  removeAll(true);

  // 4. reset the room-wide chat settings for everyone
  sc.chat("", "", `${CTRL}pubchat:0`);
  sc.chat("", "", `${CTRL}hideusers:0`);

  // 5. clean the operator's local whiteboard state
  //    (participants get cleared when they're kicked — their kicked handler
  //     already calls whiteboardForget(), stopScreenShare, stopCamera, stopMic)
  whiteboardForget();

  // 6. kick everyone else so they flush through /logout/
  for (const u of users.values()) {
    if (u.id !== sc.id) sendUserAction("kick", u.id);
  }

  // 7. give the kicks ~300ms to reach the server before we close our own socket
  await new Promise((r) => setTimeout(r, 300));
  doLeave();
}

// Open the leave menu anchored at the header button.
function openLeaveMenuFor(btn) {
  leaveMenu.open(btn, (menu) => {
    // --- بستن کلاس (operator only) ---
    if (canOp) {
      menu.appendChild(
        createMenuItem("بستن اتاق", {
          danger: true,
          icon: SVG_POWER,
          onClick: async (e) => {
            e.stopPropagation();
            leaveMenu.close();
            if (!confirm("بعد از بستن اتاق تمامی پیام ها پاک می شوند آیا مطمئن هستید؟")) return;
            await closeRoom();
          },
        }),
      );
    }

    // --- خروج (everyone) ---
    menu.appendChild(
      createMenuItem("خروج", {
        icon: SVG_LEAVE,
        onClick: (e) => {
          e.stopPropagation();
          leaveMenu.close();
          doLeave();
        },
      }),
    );
  });
}

if (leaveBtn) {
  leaveBtn.setAttribute("aria-haspopup", "menu");
  leaveBtn.setAttribute("aria-expanded", "false");
  leaveBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openLeaveMenuFor(e.currentTarget);
  });
}

// =============================================================================
// 13. USERS — list, roles, permissions
// =============================================================================
//
// `users` is our own bookkeeping of who is in the room. It is filled from the
// raw socket messages handled at the end of this section:
//
//   {type:"joined", kind:"join"|"change", permissions:[…]}   my own permissions
//   {type:"user",   kind:"add"|"change"|"delete", id, …}     somebody entered/changed/left
//   {type:"usermessage", kind:"kicked"}                      an operator kicked me
//
// Usernames arrive as "Name#key" where key starts with "m" (member) or "g"
// (guest) — parseUser() splits name from key.
//
// renderUsers() rebuilds the whole <ul class="room-users-list"> every time
// something changes. The list is tiny (a classroom), so a full rebuild is much
// simpler than diffing — and it guarantees the DOM can never get out of sync.

const users = new Map(); // userId → { id, username, key, permissions[] }
const pinnedMessages = new Map(); // chat message id → { name, text } (pinned strip, section 18)

// Human-readable role, used by the CSV export. (The *icons* in the list use
// CSS classes is-op / is-presenter / is-guest instead.)
function roleLabel(perms) {
  if (perms.includes("op")) return "مدیر";
  if (perms.includes("present")) return "ارائه‌دهنده";
  return "";
}

// "Ali#m12ab34" → { name: "Ali", key: "m12ab34" }
// "RECORDING"   → { name: "RECORDING", key: "" } (server pseudo-users have no key)
function parseUser(raw = "") {
  const m = raw.match(/^(.*)#([mg][0-9a-f]+)$/);
  return m ? { name: m[1], key: m[2] } : { name: raw, key: "" };
}

// Guest keys start with "g" — guests cannot be banned by key the same way.
function isGuest(user) {
  return !!user?.key && user.key[0] === "g";
}

// ---- Per-user mic/cam grants (the operator's toggles) ----------------------
// This map is UI-only state: the *real* permission lives on the server and
// reaches the user through the `grant:` control message. The default for a
// user with the "present" role is "both allowed", so the checkboxes start
// from the user's real state instead of always being unchecked.

const userGrants = new Map(); // userId → { cam, mic }
const getGrants = (id) =>
  userGrants.get(id) ??
  (users.get(id)?.permissions.includes("present")
    ? { cam: true, mic: true }
    : { cam: false, mic: false });

// ---- One row of the users list ---------------------------------------------

// A cam or mic "activity icon": dimmed (is-idle) when the user merely *has*
// the right, lit + blinking (is-live) while the camera is on / the mic is
// carrying speech. `idleVisible` = should the dimmed state be shown at all?
function createActivityIcon(kind, svg, live, idleVisible, liveTitle, idleTitle) {
  const icon = document.createElement("span");
  icon.className = `room-user-${kind}`; // "room-user-cam" / "room-user-mic"
  icon.innerHTML = svg;
  icon.hidden = !live && !idleVisible;
  icon.classList.toggle("is-live", live);
  icon.classList.toggle("is-idle", !live);
  setTitle(icon, live ? liveTitle : idleTitle);
  return icon;
}

// Build one <li class="room-user"> for a user.
function buildUserRow(u) {
  const li = document.createElement("li");
  li.className = "room-user";
  li.dataset.userId = u.id; // used by setSpeakingDom() and the menu button
  if (u.id === sc.id) li.classList.add("is-me");

  // person icon: colour tells the role (see room.css .room-user-icon.is-*)
  const userIcon = document.createElement("i");
  userIcon.className = "room-user-icon";
  userIcon.innerHTML = SVG_USER;

  if (u.username && (u.username.startsWith("support_") || u.username.includes("پشتیبانی"))) {
    userIcon.classList.add("is-support");
  } else {
    if (u.permissions.includes("op")) userIcon.classList.add("is-op");
    if (u.permissions.includes("present")) userIcon.classList.add("is-presenter");
    if (isGuest(u)) userIcon.classList.add("is-guest");
  }
  li.appendChild(userIcon);

  const name = document.createElement("span");
  name.className = "room-user-name";
  name.textContent = u.username || "—";
  li.appendChild(name);

  // cam / mic icons: operators also see the "idle" (allowed-but-off) state
  const g = getGrants(u.id);
  const camOn = userHasCam(u.id);
  const micOn = speaking.has(u.id);

  li.appendChild(
    createActivityIcon(
      "cam",
      SVG_CAM,
      camOn,
      canOp && g.cam,
      "دوربین روشن است",
      "دسترسی دوربین دارد",
    ),
  );
  li.appendChild(
    createActivityIcon(
      "mic",
      SVG_MIC,
      micOn,
      canOp && g.mic,
      "در حال صحبت",
      "دسترسی میکروفون دارد",
    ),
  );

  // raised hand → a little ✋ after the icons
  if (handStates.get(u.id)?.raised) {
    const handIcon = document.createElement("span");
    handIcon.className = "hand-raised-icon";
    handIcon.textContent = "✋";
    handIcon.setAttribute("aria-label", "دست بالا");
    li.appendChild(handIcon);
  }

  // operators see the three-dot menu on other users' rows (section 15)
  if (canOp && u.id !== sc.id) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "user-menu-btn";
    btn.dataset.userId = u.id;
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", `گزینه‌های ${u.username || "کاربر"}`);
    btn.innerHTML = SVG_MENU;
    li.appendChild(btn);
  }

  return li;
}

// Who is on top of the list?
//   1) operators (on both sides),
//   2) raised hands, oldest first,
//   3) everybody else in join order (Array#sort is stable → Map order stays).
function sortUsersForDisplay(list) {
  return list.sort((a, b) => {
    const aOp = a.permissions.includes("op");
    const bOp = b.permissions.includes("op");
    if (aOp !== bOp) return aOp ? -1 : 1;

    const aHand = handStates.get(a.id);
    const bHand = handStates.get(b.id);
    if (aHand && bHand) return aHand.time - bHand.time;
    if (aHand) return -1;
    if (bHand) return 1;

    return 0;
  });
}

// Rebuild the whole users list. Cheap enough at classroom size, and it means
// every counter / icon / sort order is always consistent.
function renderUsers() {
  // remember an open row menu: its button is replaced by this re-render
  const reopenId = userMenu.trigger?.dataset.userId ?? null;

  let visible = [...users.values()];
  // hidden-users mode: non-operators see only themselves + operators
  if (hideUsers && !canOp) {
    visible = visible.filter((u) => u.id === sc.id || u.permissions.includes("op"));
  }
  const list = sortUsersForDisplay(visible);

  usersArea.querySelector(".room-users-count").textContent = `کاربران (${list.length})`;
  const ul = usersArea.querySelector(".room-users-list");
  ul.replaceChildren();

  for (const u of list) ul.appendChild(buildUserRow(u));

  // The recording timer element is inserted next to the record button; if the
  // list re-render happens while recording, re-assert the button state.
  setRecording(isRecordingNow());

  // Point the open menu (if any) at its new button, or close it if the user
  // disappeared from the list.
  if (reopenId) {
    const nb = ul.querySelector(`.user-menu-btn[data-user-id="${CSS.escape(reopenId)}"]`);
    if (nb) userMenu.retarget(nb);
    else userMenu.close();
  }
}

// ── Raw socket messages that change the users list / my permissions ──────────
//
// (sc.socket already exists: sc.connect(wsUrl) ran in section 04.)

sc.socket.addEventListener("message", (e) => {
  let m;
  try {
    m = JSON.parse(e.data);
  } catch {
    return;
  }

  // An operator kicked me → flush everything and go through /logout/.
  if (m.type === "usermessage" && m.kind === "kicked") {
    manualLeave = true; // stop the reload-on-close handler
    clearOpTimerStart();
    stopOpTimer();
    clearShareIntent();
    whiteboardForget();
    stopScreenShare();
    stopCamera();
    stopMic();
    window.location.href = `/r/${group}/logout/`; // flush → login page
    return;
  }

  // The server confirmed (or changed) my own membership. This is where the
  // script learns whether it is an operator and what tools it may use.
  if (m.type === "joined" && (m.kind === "join" || m.kind === "change")) {
    canOp = (m.permissions || []).includes("op");
    canPresent = (m.permissions || []).includes("present");
    document.body.classList.toggle("can-op", canOp); // room.css shows op-only UI via body.can-op
    if (canOp) startOpTimer();
    else stopOpTimer();
    applyTools();
    syncPresentationStopButton();
    renderUsers();
    // Hide the record button if the room doesn't allow recording OR I'm not op
    recBtn.hidden = !allowRecording || !canOp;
    restoreAfterRefresh();
  }

  if (m.type !== "user") return;

  if (m.kind === "delete") {
    users.delete(m.id);
    handStates.delete(m.id); // they left → forget their raised hand
    whiteboardOwnerLeft(m.id); // if they owned the whiteboard, viewers hide it
  } else {
    const p = parseUser(m.username || "");
    users.set(m.id, {
      id: m.id,
      username: p.name,
      key: p.key,
      permissions: m.permissions || [],
    });

    // an operator (re)joined and missed my earlier raise → tell them again
    if (myHandRaised && m.id !== sc.id) {
      const myTime = handStates.get(sc.id)?.time || Date.now();
      sc.chat("", m.id, `${CTRL}hand:1:${myTime}`);
    }
  }
  renderUsers();
});

// =============================================================================
// 14. VOICE ACTIVITY — who is speaking right now
// =============================================================================
//
// A conference app shows a blinking mic next to whoever is talking. Getting
// that information reliably is harder than it looks:
//
//   • the server does not tell us "X is speaking" for microphone streams,
//   • so we look at the numbers OURSELVES: every remote microphone stream is
//     tapped with a WebAudio AnalyserNode and we compute its RMS (loudness).
//   • three tricks make it feel stable (see voiceActive()):
//       – an adaptive noise floor (a fan or a hiss must not count as speech),
//       – hysteresis (start at one level, stop at a lower level),
//       – an onset debounce (2 consecutive loud ticks before "on").
//   • a small hold timer (SPEAK_HOLD_MS) keeps the icon lit between words.
//
// The tick runs every 150 ms from one setInterval at the bottom of this
// section. It works for remote mics AND for my own mic (selfVoice()).

const userMedia = new Map(); // userId → { cams: Set<streamId>, mics: Map<streamId, stream> }
const speaking = new Set(); // userIds talking right now
const talkUntil = new Map(); // userId → performance.now() until which the icon stays on

const SPEAK_HOLD_MS = 700; // keep the icon lit between words, no flicker
const SPEAK_ON = 0.04; // RMS needed to START speaking (~ -28 dBFS)
const SPEAK_OFF = 0.02; // RMS below which speech has ended (hysteresis)
const NOISE_CAP = 0.015; // ceiling for the adaptive noise floor

// One shared AudioContext for every analyser. Browsers start it "suspended"
// until a user gesture; we resume it on the first pointer/key press.
let audioCtx = null;
let meter = null; // my own microphone's meter
const remoteMeters = new Map(); // streamId → meter

function sharedCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  return audioCtx;
}

["pointerdown", "keydown"].forEach((ev) =>
  document.addEventListener(
    ev,
    () => {
      if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
    },
    { passive: true },
  ),
);

// Which user owns a downstream stream? Galene fills stream.source for us;
// the username lookup is only a fallback for older protocol versions.
function streamOwnerId(stream) {
  if (stream.source) return stream.source; // Galene: id of the user that sends it
  for (const u of users.values()) if (u.username && u.username === stream.username) return u.id;
  return null;
}

function dropRemoteMeter(streamId) {
  const m = remoteMeters.get(streamId);
  if (!m) return;
  try {
    m.src.disconnect();
    m.an.disconnect();
    m.sink?.disconnect();
  } catch {}
  remoteMeters.delete(streamId);
}

// Called from ondowntrack: remember that this user has a camera / microphone.
function trackUserMedia(stream) {
  if (stream.label !== "camera" && stream.label !== "microphone") return;
  const uid = streamOwnerId(stream);
  if (!uid) return console.warn("[media] cannot tell who owns stream", stream.id);
  stream._ownerId = uid;

  let m = userMedia.get(uid);
  if (!m) userMedia.set(uid, (m = { cams: new Set(), mics: new Map() }));

  let changed = false;
  if (stream.label === "camera" && !m.cams.has(stream.id))
    (m.cams.add(stream.id), (changed = true));
  if (stream.label === "microphone" && !m.mics.has(stream.id))
    (m.mics.set(stream.id, stream), (changed = true));
  if (changed) renderUsers(); // redraw the icons
}

// Called from stream.onclose: the stream is gone.
function untrackUserMedia(stream) {
  const uid = stream._ownerId ?? streamOwnerId(stream);
  const m = uid && userMedia.get(uid);
  if (!m) return;

  const hadCam = m.cams.delete(stream.id);
  const hadMic = m.mics.delete(stream.id);
  if (hadMic) dropRemoteMeter(stream.id);
  if (!m.cams.size && !m.mics.size) userMedia.delete(uid);

  if (hadMic && !m.mics.size) {
    // their last mic is gone → they cannot be "speaking" any more
    speaking.delete(uid);
    talkUntil.delete(uid);
  }
  if (hadCam || hadMic) renderUsers();
}

// "Does this user have a camera on?" — my own camera has no downstream stream,
// so I check my own flag; for everyone else it is the cams Set.
function userHasCam(id) {
  return id === sc.id ? !!camStream : (userMedia.get(id)?.cams.size ?? 0) > 0;
}

// ---- The voice detector ----------------------------------------------------

// Is there a live, enabled audio track in this MediaStream?
function hasLiveAudio(ms) {
  return (ms?.getAudioTracks?.() || []).some((t) => t.readyState === "live" && t.enabled);
}

// RMS (root mean square) loudness of the analyser's current buffer:
// 0 = silence, ~0.1 = normal speech, 1 = clipping.
function rms(an, buf) {
  an.getByteTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) {
    const d = (v - 128) / 128; // bytes are 0..255 with 128 = silence
    sum += d * d;
  }
  return Math.sqrt(sum / buf.length);
}

// Decide "speaking / not speaking" for one meter at one loudness sample.
function voiceActive(m, lvl) {
  // adaptive noise floor: falls fast in silence, creeps up slowly, capped
  if (m.floor == null) m.floor = lvl;
  m.floor += (lvl - m.floor) * (lvl < m.floor ? 0.25 : 0.01);
  if (m.floor > NOISE_CAP) m.floor = NOISE_CAP;

  const on = Math.max(SPEAK_ON, m.floor * 3);
  const off = Math.max(SPEAK_OFF, m.floor * 2);

  if (lvl >= on) m.hot = Math.min((m.hot || 0) + 1, 10);
  else if (lvl <= off) m.hot = 0;
  // between off and on: keep previous state (hysteresis).
  // require 2 sustained ticks (~300ms) so a noise spike never starts a blink.
  return m.hot >= 2;
}

// Create an AnalyserNode on a MediaStream.
// `withSink` connects the analyser to a zero-gain node so the audio graph is
// actually pulled in every browser (otherwise some browsers optimise it away).
function makeMeter(ms, withSink) {
  const ctx = sharedCtx();
  const src = ctx.createMediaStreamSource(ms);
  const an = ctx.createAnalyser();
  an.fftSize = 512;
  src.connect(an);

  const m = { id: ms.id, src, an, buf: new Uint8Array(an.fftSize), floor: null, hot: 0 };

  if (withSink) {
    const sink = ctx.createGain();
    sink.gain.value = 0; // silent pull so the graph runs in every browser
    an.connect(sink);
    sink.connect(ctx.destination);
    m.sink = sink;
  }
  return m;
}

// Someone else's microphone: analyser tapped on their incoming stream.
function remoteVoice(stream) {
  const ms = stream.stream;
  if (!hasLiveAudio(ms)) {
    dropRemoteMeter(stream.id);
    return false;
  }
  try {
    let m = remoteMeters.get(stream.id);
    if (!m || m.id !== ms.id) {
      dropRemoteMeter(stream.id);
      m = makeMeter(ms, true);
      remoteMeters.set(stream.id, m);
    }
    return voiceActive(m, rms(m.an, m.buf));
  } catch {
    return false;
  }
}

function dropMeter() {
  try {
    meter?.src.disconnect();
  } catch {}
  meter = null;
}

// My own microphone: analyser on my local stream (never connected to speakers).
function selfVoice() {
  const ms = micStream?.stream;
  if (!hasLiveAudio(ms)) {
    dropMeter();
    return false;
  }
  try {
    if (!meter || meter.id !== ms.id) {
      dropMeter();
      meter = makeMeter(ms, false);
    }
    return voiceActive(meter, rms(meter.an, meter.buf));
  } catch {
    return false;
  }
}

// Update just ONE row's mic icon (cheaper than renderUsers on every tick).
function setSpeakingDom(uid, on) {
  const li = usersArea.querySelector(`.room-user[data-user-id="${CSS.escape(uid)}"]`);
  const icon = li?.querySelector(".room-user-mic");
  if (!icon) return;
  const idle = canOp && getGrants(uid).mic;
  icon.hidden = !on && !idle;
  icon.classList.toggle("is-live", on);
  icon.classList.toggle("is-idle", !on);
  setTitle(icon, on ? "در حال صحبت" : "دسترسی میکروفون دارد");
}

// ---- The 150 ms heartbeat ---------------------------------------------------
let lastSelfCam = false;

setInterval(() => {
  if (!joined) return;
  const now = performance.now();

  // my own camera has no incoming stream: watch the flag, re-render if it flips
  const selfCam = !!camStream;
  if (selfCam !== lastSelfCam) {
    lastSelfCam = selfCam;
    renderUsers();
  }

  // every remote mic: sample loudness, hold the icon on briefly when loud
  for (const [uid, m] of userMedia) {
    let voice = false;
    for (const st of m.mics.values()) voice = remoteVoice(st) || voice;
    if (voice) talkUntil.set(uid, now + SPEAK_HOLD_MS);
  }
  if (sc.id && selfVoice()) talkUntil.set(sc.id, now + SPEAK_HOLD_MS);

  // apply the state changes (only touch the DOM when it really changed)
  for (const [uid, until] of talkUntil) {
    const on = until > now;
    if (on !== speaking.has(uid)) {
      if (on) speaking.add(uid);
      else speaking.delete(uid);
      setSpeakingDom(uid, on);
    }
    if (!on) talkUntil.delete(uid);
  }
}, 150);

// =============================================================================
// 15. USER CONTEXT MENU — grant mic/cam, kick, ban
// =============================================================================
//
// The three-dot button on each row (operators only) opens this menu:
//
//   • دوربین / میکروفون  – checkboxes. Toggling one sends
//         CTRL grant:{"mic":…,"cam":…}  to that user, and when needed a
//         Galene userAction "present"/"unpresent" so the server actually
//         allows them to publish media.
//   • اخراج از اتاق      – kick (Galene userAction "kick").
//   • مسدود کردن         – ban by key through the HTTP API, then kick.
//
// One global `change` listener below handles every checkbox (the inputs carry
// data-action / data-user-id), so the menu itself needs no per-item listener.

const userMenu = createPopupMenu(); // no extra class: a plain "user-menu"

function openUserMenuFor(btn, user) {
  const grants = getGrants(user.id);

  userMenu.open(btn, (menu) => {
    const header = document.createElement("div");
    header.className = "user-menu-header";
    header.textContent = user.username || "—";
    menu.appendChild(header);

    // --- mic / cam checkboxes ---
    const options = [
      ["cam", "دوربین", SVG_CAM, grants.cam],
      ["mic", "میکروفون", SVG_MIC, grants.mic],
    ];
    for (const [action, label, icon, checked] of options) {
      const item = document.createElement("label");
      item.className = "user-menu-item";
      item.setAttribute("role", "menuitemcheckbox");
      item.setAttribute("aria-checked", String(checked));

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.dataset.action = action; // read by the global change listener below
      cb.dataset.userId = user.id;

      const iconWrap = document.createElement("span");
      iconWrap.innerHTML = icon;

      const text = document.createElement("span");
      text.textContent = label;

      item.append(cb, iconWrap.firstChild, text);
      menu.appendChild(item);
    }

    // --- operator-only actions (not for other operators) ---
    if (!user.permissions.includes("op")) {
      menu.appendChild(createMenuSeparator());

      // Kick
      menu.appendChild(
        createMenuItem("اخراج از اتاق", {
          danger: true,
          icon: SVG_KICK,
          onClick: (e) => {
            e.stopPropagation(); // the outside-click handler must not interfere
            if (confirm(`آیا از اخراج "${user.username}" اطمینان دارید؟`)) {
              sendUserAction("kick", user.id);
              userMenu.close();
            }
          },
        }),
      );

      // Ban (needs a key; guests without a key cannot be banned)
      if (user.key) {
        menu.appendChild(createMenuSeparator());
        menu.appendChild(
          createMenuItem("مسدود کردن", {
            danger: true,
            icon: SVG_BAN,
            onClick: async (e) => {
              e.stopPropagation();
              if (!confirm(`آیا از مسدود کردن "${user.username}" اطمینان دارید؟`)) return;

              const res = await fetch(`/r/${group}/ban/`, {
                method: "POST",
                headers: {
                  "X-CSRFToken": csrf(),
                  "Content-Type": "application/x-www-form-urlencoded",
                },
                body: `user_key=${encodeURIComponent(user.key)}`,
              }).catch(() => null);

              if (!res || !res.ok) {
                notify("خطا در مسدودسازی");
                return;
              }

              // Disconnect them now; their kicked handler redirects to /logout/.
              sendUserAction("kick", user.id);
              userMenu.close();
            },
          }),
        );
      }
    }
  });
}

// Open from any three-dot button in the users list (event delegation: the list
// is re-rendered constantly, so listening on document survives that).
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".user-menu-btn");
  if (!btn) return;
  const user = users.get(btn.dataset.userId);
  if (user) openUserMenuFor(btn, user);
});

// Checkbox toggles inside the user menu.
document.addEventListener("change", (e) => {
  const cb = e.target;
  if (!cb.matches?.('.user-menu input[type="checkbox"]')) return;
  if (!cb.dataset.action || !cb.dataset.userId) return; // settings checkbox, not a grant toggle

  const { action, userId } = cb.dataset;
  const grants = getGrants(userId);
  grants[action] = cb.checked;
  userGrants.set(userId, grants);
  cb.closest(".user-menu-item").setAttribute("aria-checked", String(cb.checked));
  handleUserMenuAction(action, userId, cb.checked);
});

// Galene userAction: kick / present / unpresent … (the protocol has a helper,
// this fallback keeps the code working with older protocol.js builds).
function sendUserAction(kind, dest) {
  if (typeof sc.userAction === "function") sc.userAction(kind, dest);
  else sc.send({ type: "useraction", source: sc.id, dest, kind });
}

// What a mic/cam checkbox toggle does:
//  1. tell THAT user the new grant (they apply it with applyTools()),
//  2. give / take the Galene "present" permission so the server lets them publish,
//  3. granting also answers their raised hand (it leaves the queue).
function handleUserMenuAction(action, userId, enabled) {
  const user = users.get(userId);
  if (!user || !canOp) return;

  const g = getGrants(userId);
  const hasPresent = user.permissions.includes("present");
  const shouldPresent = g.mic || g.cam;

  sc.chat("", userId, `${CTRL}grant:${JSON.stringify({ mic: g.mic, cam: g.cam })}`);
  if (shouldPresent && !hasPresent) sendUserAction("present", userId);
  if (!shouldPresent && hasPresent) sendUserAction("unpresent", userId);

  // granting mic/cam = answering their hand → remove it from the queue now
  if (enabled && handStates.delete(userId)) renderUsers();
  renderUsers();
}

// ---- Export the list of present users as CSV (operator menu action) --------
function exportUsersCSV() {
  if (!canOp) return;

  // CSV header, with BOM (\uFEFF) so Excel renders Persian/UTF-8 correctly
  const rows = [["نام", "نقش", "شناسه (Key)"]];

  for (const u of users.values()) {
    let role = "شرکت‌کننده";
    if (u.permissions.includes("op")) {
      role = "مدیر";
    } else if (u.permissions.includes("present")) {
      role = "ارائه‌دهنده";
    } else if (u.key && u.key.startsWith("g")) {
      role = "مهمان";
    }

    // Wrap in quotes and escape inner quotes → CSV-safe (names may contain ",")
    const safeName = `"${(u.username || "نامشخص").replace(/"/g, '""')}"`;
    const safeRole = `"${role}"`;
    const safeKey = `"${u.key || "-"}"`;

    rows.push([safeName, safeRole, safeKey]);
  }

  // Join with \r\n (Windows line endings) — Excel-compatibility again
  const csvContent = "\uFEFF" + rows.map((r) => r.join(",")).join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);

  const dateStr = new Date().toISOString().slice(0, 10);
  downloadURL(url, `users-${group}-${dateStr}.csv`);
  URL.revokeObjectURL(url);

  notify("فایل خروجی با موفقیت دانلود شد", "success");
}

// =============================================================================
// 16. CHAT — messages, history, sending, receiving
// =============================================================================
//
// How chat works in this app:
//
//   • The server stores the chat history. GET /r/<group>/chat/ returns it;
//     POST /r/<group>/chat/send/ saves one message and answers with its id.
//   • DELIVERY is done by Galene: sc.chat(kind, dest, text). dest "" means
//     "everyone", dest <userId> means "privately to that user".
//     Because sc.chat only carries text, the saved message id is smuggled in
//     with a prefix:   @@mid:<id>@@<the text>
//   • INCOMING chat messages arrive as raw socket messages of type "chat";
//     they are handled in section 17 (that handler also understands the CTRL
//     control channel).
//
// Who may write what:
//   • operator      → to everyone ("همه") or to one user (the chat-to dropdown)
//   • participant   → public chat ON : message goes to everyone
//                     public chat OFF: message goes privately to the operators
//                     (the teacher), who then relay information to the class.

const isPresenterPerms = (perms) => perms.includes("op"); // "the teacher" = operator

// Save a chat message on the server. Returns the JSON response ({ id, … }) or
// null when something went wrong (offline, 403, …).
async function saveChat(text, toKey, toName) {
  return fetch(`/r/${group}/chat/send/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRFToken": csrf() },
    body: JSON.stringify({ text, to_key: toKey, to_name: toName }),
  })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
}

// ── Load the chat history once when the page opens ───────────────────────────
// The response also carries the current room settings (public chat, hidden
// users) so the UI starts from the same state everybody else is in.

fetch(`/r/${group}/chat/`)
  .then((r) => r.json())
  .then(({ public_chat, messages, hide_users }) => {
    if (typeof public_chat === "boolean") {
      publicChat = public_chat;
      syncPublicChatUI();
    }
    if (typeof hide_users === "boolean" && hide_users !== hideUsers) {
      hideUsers = hide_users;
      renderUsers();
    }
    (messages || []).forEach((m) =>
      addChat({
        id: m.id,
        name: m.name,
        text: m.text,
        time: m.time,
        mine: m.mine,
        priv: m.priv,
        toName: m.to_name,
        pinned: m.pinned,
      }),
    );
    renderPinnedStrip();
  })
  .catch((err) => console.error("chat history failed:", err));

// ── Plain text → text nodes + clickable links ────────────────────────────────
// We never use innerHTML for message text (that would be an XSS hole). Instead
// we split the text around URLs and build either a text node or an <a>.
function appendChatText(container, text) {
  const urlRegex = /(https?:\/\/[^\s<]+)/g; // capture group → split keeps the URLs
  for (const part of text.split(urlRegex)) {
    if (/^https?:\/\//.test(part)) {
      const a = document.createElement("a");
      a.href = part;
      a.target = "_blank";
      a.rel = "noopener noreferrer"; // no window.opener access, no referrer leak
      a.textContent = part;
      container.appendChild(a);
    } else {
      container.appendChild(document.createTextNode(part));
    }
  }
}

// ── Append one message to the chat log ───────────────────────────────────────
// `mine` = sent by me (right-aligned). `priv` = private message. `pinned` adds
// the 📌 marker and remembers the text for the pinned strip.
function addChat({ id, name, text, time, mine, priv, toName, pinned }) {
  const row = document.createElement("div");
  row.className = "chat-msg" + (mine ? " mine" : "");
  if (id) row.dataset.id = id; // used by removeChatMessage / jump-to-message

  if (pinned) {
    row.classList.add("pinned");
    if (id) pinnedMessages.set(id, { name: name || "—", text: text || "" });
  }

  // ---- head: pin marker, sender name, (private tag), time, menu button ----
  const head = document.createElement("div");
  head.className = "chat-head";

  if (pinned) {
    const pin = document.createElement("span");
    pin.className = "chat-pin";
    pin.textContent = "📌";
    pin.setAttribute("aria-label", "پین شده");
    head.appendChild(pin);
  }

  const who = document.createElement("strong");
  who.className = "display-name";
  who.textContent = mine ? "شما" : name || "—";
  head.appendChild(who);

  if (priv) {
    // placeholder span kept for the private-message badge slot
    const tag = document.createElement("span");
    head.appendChild(tag);
  }

  const t = document.createElement("small");
  t.className = "chat-time";
  t.textContent = new Date(time || Date.now()).toLocaleTimeString("fa-IR", {
    hour: "2-digit",
    minute: "2-digit",
  });
  head.appendChild(t);

  if (id) {
    // the three-dot menu (pin/delete) — operators only via CSS (body.can-op)
    const actionsBtn = document.createElement("button");
    actionsBtn.type = "button";
    actionsBtn.className = "chat-actions-btn";
    actionsBtn.dataset.msgId = id;
    actionsBtn.setAttribute("aria-label", "گزینه‌های پیام");
    actionsBtn.setAttribute("aria-haspopup", "menu");
    actionsBtn.setAttribute("aria-expanded", "false");
    actionsBtn.innerHTML = SVG_MENU;
    actionsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openChatMenuFor(actionsBtn, id, row.classList.contains("pinned"));
    });
    head.appendChild(actionsBtn);
  }

  // ---- body: the text with clickable links ----
  const body = document.createElement("div");
  body.className = "chat-text";
  appendChatText(body, text);

  row.append(head, body);
  chatLog.appendChild(row);

  // keep the log light: the oldest messages fall off after 200
  while (chatLog.children.length > 200) chatLog.firstChild.remove();

  // always scroll to the newest message
  chatLog.scrollTop = chatLog.scrollHeight;
}

// ── Operator "send to" dropdown: everyone, or one specific user ──────────────
// Rebuilds the <select class="chat-to"> options from the current users list.
// NOTE: the original session.js defined this function but nothing called it —
// the dropdown therefore never refreshed. It is wired to renderUsers() only if
// you want that behaviour: see the comment in renderUsers() (section 13).
function updateChatTargets() {
  chatTo.hidden = !canOp;
  if (!canOp) return;
  const prev = chatTo.value;
  chatTo.replaceChildren(new Option("همه", ""));
  for (const u of users.values()) {
    if (u.id === sc.id) continue;
    chatTo.appendChild(new Option(`خصوصی: ${u.username}`, u.id));
  }
  chatTo.value = [...chatTo.options].some((o) => o.value === prev) ? prev : "";
}

// ── Sending a message ────────────────────────────────────────────────────────

let lastSent = 0; // simple flood guard: one message per second max

chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!joined) return notify("هنوز به اتاق وصل نشده‌اید");

  const text = chatInput.value.trim();
  if (!text) return;
  if (Date.now() - lastSent < 1000) return; // double-click protection
  lastSent = Date.now();
  chatInput.value = "";

  // where does this message go?
  let toKey = "",
    toName = "",
    priv = false,
    destIds = [];

  if (canOp) {
    // operator: "" = broadcast, otherwise the id of one user
    const dest = chatTo.value;
    if (!dest) {
      destIds = [""];
    } else {
      const target = users.get(dest);
      toKey = target?.key || "";
      toName = target?.username || "";
      priv = true;
      destIds = [dest];
    }
  } else if (publicChat) {
    // participant + public chat on → everyone sees it
    toKey = "";
    toName = "";
    priv = false;
    destIds = [""];
  } else {
    // participant + private mode → goes to every operator ("the teacher")
    const presenters = [...users.values()].filter((u) => isPresenterPerms(u.permissions));
    if (!presenters.length) return notify("مدرس در اتاق نیست");
    toKey = "presenters";
    toName = "مدرس";
    priv = true;
    destIds = presenters.map((p) => p.id);
  }

  // 1. store it on the server (this is what gives the message its id)
  const saved = await saveChat(text, toKey, toName);
  if (!saved?.id) return notify("خطا در ارسال پیام");

  // 2. deliver it through Galene (id smuggled in the "@@mid:" prefix)
  const payload = `@@mid:${saved.id}@@${text}`;
  destIds.forEach((id) => sc.chat("", id, payload));

  // 3. show it locally right away (the server does not echo my own messages
  //    back to me, so without this line I would not see what I sent)
  addChat({
    id: saved.id,
    text,
    time: Date.now(),
    mine: true,
    priv,
    toName,
  });
});

// =============================================================================
// 17. CHAT CONTROL CHANNEL — operator commands travelling inside chat
// =============================================================================
//
// Every chat message (including our own control commands) arrives here as a
// raw socket message:
//     { type: "chat", source, dest, username, time, privileged, value }
//
// Two kinds of messages:
//   1. value starts with CTRL ("@@xroom:") → a command for the app. It is
//      never shown in the log.
//   2. anything else → a human chat message. The optional "@@mid:<id>@@" prefix
//      is stripped and the message is appended to the log.
//
// The command list (everything except hand: is operator-only):
//
//   hand:1[:ts] / hand:0    a hand went up (with its timestamp) / went down
//   hand-down-all           lower every hand at once
//   grant:{mic,cam}         my mic/cam rights changed → applyTools()
//   del:<id>                delete chat message <id> everywhere
//   pin:<id>:<0|1>:<json>   pin / unpin message <id> (json = name/text/time)
//   pubchat:0|1             switch public chat on/off for everyone
//   hideusers:0|1           hide the users list from participants
//   present:<json|stop>     legacy single-file presentation start / stop
//   optimer:<ts|stop>       operator room timer start / stop
//   campromote:<sid>        promote camera stream <sid> into the share area
//   camdemote:<sid>         demote it again

sc.socket.addEventListener("message", (e) => {
  let m;
  try {
    m = JSON.parse(e.data);
  } catch {
    return;
  }
  if (m.type !== "chat" || !m.value) return;

  // ---- control channel: @@xroom:<verb>… ----
  if (m.value.startsWith(CTRL)) {
    handleControlChat(m.value.slice(CTRL.length), m);
    return;
  }

  if (m.source && m.source === sc.id) return; // my own message echo
  handleIncomingChat(m);
});

// One "@@xroom:" command. `m` is the full socket message (for source/time).
function handleControlChat(payload, m) {
  // ---- hand raise: anybody may send this one ----
  if (payload.startsWith("hand:")) {
    if (!m.source || m.source === sc.id) return;

    // payload is "hand:1" (old) or "hand:1:<ts>" (new); also "hand:0"
    const parts = payload.split(":");
    if (parts[1] === "1") {
      if (!handStates.has(m.source)) {
        const ts = parts[2] ? parseInt(parts[2], 10) : Date.parse(m.time) || Date.now();
        handStates.set(m.source, { raised: true, time: ts || Date.now() });
      }
    } else {
      handStates.delete(m.source);
    }
    renderUsers();
    return;
  }

  // ---- everything below must come from an operator ----
  const from = users.get(m.source);
  if (!from || !from.permissions.includes("op")) return;

  if (payload.startsWith("grant:")) {
    // my own mic/cam rights changed (sent by an operator to me)
    try {
      granted = JSON.parse(payload.slice(6));
    } catch {
      return;
    }
    applyTools();
    // the operator answered my hand with mic/cam → put it down AND tell them
    if ((granted.mic || granted.cam) && myHandRaised) setMyHand(false);
    notify(
      granted.mic || granted.cam
        ? "مدرس اجازه استفاده از ابزار را به شما داد"
        : "دسترسی شما برداشته شد",
    );
  } else if (payload.startsWith("del:")) {
    const id = parseInt(payload.slice(4), 10);
    if (!isNaN(id)) removeChatMessage(id);
  } else if (payload.startsWith("pin:")) {
    const parts = payload.split(":");
    const id = parseInt(parts[1], 10);
    const pin = parts[2] === "1";
    let pinData = null;
    if (parts[3]) {
      try {
        pinData = JSON.parse(decodeURIComponent(parts[3]));
      } catch {}
    }
    if (!isNaN(id)) {
      // the message may be older than what is in my log → add it from the data
      if (pin && pinData && !document.querySelector(`.chat-msg[data-id="${id}"]`)) {
        addChat({
          id,
          name: pinData.name,
          text: pinData.text,
          time: pinData.time || Date.now(),
          mine: false,
          priv: false,
          pinned: true,
        });
      }
      applyPinToMessage(id, pin, pinData?.name, pinData?.text);
    }
  } else if (payload.startsWith("pubchat:")) {
    publicChat = payload.endsWith(":1");
    syncPublicChatUI();
    notify(publicChat ? "چت عمومی فعال شد" : "چت به حالت خصوصی بازگشت");
  } else if (payload.startsWith("hideusers:")) {
    hideUsers = payload.endsWith(":1");
    renderUsers();
  } else if (payload.startsWith("present:")) {
    // legacy single-file presentation signalling (kept so older clients agree)
    const sub = payload.slice(8);
    if (sub === "stop") {
      renderPresentation(null);
    } else {
      try {
        const file = JSON.parse(decodeURIComponent(sub));
        renderPresentation(file);
      } catch {}
    }
  } else if (payload === "hand-down-all") {
    handStates.clear();
    myHandRaised = false; // participants can raise again right after
    syncHandBtn();
    renderUsers();
  } else if (payload.startsWith("optimer:")) {
    const sub = payload.slice(8);
    if (sub === "stop") {
      stopOpTimer();
    } else {
      const start = parseInt(sub, 10);
      updateOpTimerStart(start);
    }
  } else if (payload.startsWith("campromote:")) {
    const sid = payload.slice(11);
    if (sid) promoteCam(sid, { broadcast: false });
  } else if (payload.startsWith("camdemote:")) {
    const sid = payload.slice(10);
    if (sid) demoteCam(sid, { broadcast: false });
  }
}

// A normal (human) chat message.
function handleIncomingChat(m) {
  // ---- optionally strip the @@mid:<id>@@ prefix ----
  let msgId = null;
  let msgText = m.value;
  const idMatch = msgText.match(/^@@mid:(\d+)@@([\s\S]*)$/);
  if (idMatch) {
    msgId = parseInt(idMatch[1], 10);
    msgText = idMatch[2];
  }

  const sender = users.get(m.source);
  const fromPresenter = sender ? isPresenterPerms(sender.permissions) : !!m.privileged;
  const priv = !!m.dest;

  // Public chat off → participants only see their own private threads (and
  // what operators send them). `m.privileged` messages are always let through.
  if (!canOp && !priv && !fromPresenter && !publicChat) return;

  addChat({
    id: msgId,
    name: sender?.username || parseUser(m.username).name,
    text: msgText,
    time: m.time,
    mine: false,
    priv,
  });
}

// =============================================================================
// 18. CHAT MESSAGE MENU — pin / delete a message
// =============================================================================
//
// Operators get a three-dot button on every message. It opens this menu:
//   • پین کردن / برداشتن پین  – pin the message to the strip above the log
//   • حذف                       – delete it for everybody
//
// Pinning is stored on the server (POST …/chat/<id>/pin/) and then broadcast
// with a CTRL pin: command. Deleting works the same way (del:).

const chatMenu = createPopupMenu("chat-menu");

function openChatMenuFor(btn, msgId, isPinned) {
  chatMenu.open(btn, (menu) => {
    menu.appendChild(
      createMenuItem(isPinned ? "برداشتن پین" : "پین کردن", {
        icon: SVG_PIN,
        onClick: (e) => {
          e.stopPropagation();
          togglePin(msgId, !isPinned);
        },
      }),
    );

    menu.appendChild(
      createMenuItem("حذف", {
        danger: true,
        icon: ICON_DELETE,
        onClick: (e) => {
          e.stopPropagation();
          deleteMessage(msgId);
        },
      }),
    );
  });
}

// Delete a message: ask the server, remove locally, then tell everybody else.
async function deleteMessage(id) {
  chatMenu.close();
  if (!confirm("آیا از حذف این پیام اطمینان دارید؟")) return;

  const data = await postJSON(`/r/${group}/chat/${id}/delete/`);
  if (!data) return notify("خطا در حذف پیام");

  removeChatMessage(id);
  sc.chat("", "", `${CTRL}del:${id}`);
}

// Remove one message from the DOM (also forget it if it was pinned).
function removeChatMessage(id) {
  document.querySelector(`.chat-msg[data-id="${id}"]`)?.remove();
  pinnedMessages.delete(id);
  renderPinnedStrip();
}

// Pin / unpin a message: server first, then local UI, then broadcast.
async function togglePin(id, pinned) {
  chatMenu.close();

  const data = await postJSON(`/r/${group}/chat/${id}/pin/`, { pinned });
  if (!data) return notify("خطا در پین کردن");

  applyPinToMessage(id, pinned, data.name, data.text);

  // encodeURIComponent so Persian text + colons survive the ":"-separated format
  const encoded = encodeURIComponent(
    JSON.stringify({ name: data.name, text: data.text, time: data.time }),
  );
  sc.chat("", "", `${CTRL}pin:${id}:${pinned ? 1 : 0}:${encoded}`);
}

// Apply a pin state to a message that may (or may not) be in my log.
function applyPinToMessage(id, pinned, name, text) {
  const el = document.querySelector(`.chat-msg[data-id="${id}"]`);

  if (pinned) {
    el?.classList.add("pinned");
    if (!pinnedMessages.has(id)) {
      const n = name || el?.querySelector(".chat-head strong")?.textContent || "—";
      const t = text || el?.querySelector(".chat-text")?.textContent || "";
      if (t) pinnedMessages.set(id, { name: n, text: t });
    }
    const head = el?.querySelector(".chat-head");
    if (head && !head.querySelector(".chat-pin")) {
      const pin = document.createElement("span");
      pin.className = "chat-pin";
      pin.textContent = "📌";
      pin.setAttribute("aria-label", "پین شده");
      head.insertBefore(pin, head.firstChild);
    }
  } else {
    el?.classList.remove("pinned");
    pinnedMessages.delete(id);
    el?.querySelector(".chat-pin")?.remove();
  }

  renderPinnedStrip();
}

// ── The pinned strip above the chat log ──────────────────────────────────────
// One row per pinned message: 📌 name text [three-dot button]. Clicking a row
// jumps to the original message in the log and flashes it (room.css → .flash).
function renderPinnedStrip() {
  if (!pinnedStrip) return;
  pinnedStrip.replaceChildren();

  if (pinnedMessages.size === 0) {
    pinnedStrip.hidden = true;
    return;
  }
  pinnedStrip.hidden = false;

  for (const [id, info] of pinnedMessages) {
    const item = document.createElement("div");
    item.className = "chat-pinned-item";
    item.dataset.id = id;
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");

    const pin = document.createElement("span");
    pin.className = "chat-pin";
    pin.textContent = "📌";
    pin.setAttribute("aria-label", "پین شده");
    item.appendChild(pin);

    const name = document.createElement("strong");
    name.textContent = info.name || "—";
    item.appendChild(name);

    const text = document.createElement("span");
    text.className = "chat-pinned-text";
    text.textContent = info.text || "";
    item.appendChild(text);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chat-actions-btn";
    btn.dataset.msgId = id;
    btn.setAttribute("aria-label", "گزینه‌های پیام پین شده");
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = SVG_MENU;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openChatMenuFor(btn, id, true);
    });
    item.appendChild(btn);

    // click the row (not the menu button) → jump to the message in the log
    const jump = () => {
      const el = chatLog.querySelector(`.chat-msg[data-id="${id}"]`);
      if (!el) {
        notify("پیام در حال حاضر در تاریخچه نیست. برای دیدن آن صفحه را رفرش کنید.");
        return;
      }
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.remove("flash");
      void el.offsetWidth; // force reflow so the animation can restart
      el.classList.add("flash");
      setTimeout(() => el.classList.remove("flash"), 1200);
    };
    item.addEventListener("click", (e) => {
      if (e.target.closest(".chat-actions-btn")) return;
      jump();
    });
    item.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        jump();
      }
    });

    pinnedStrip.appendChild(item);
  }
}

// =============================================================================
// 19. CHAT SETTINGS — the public-chat toggle (operators)
// =============================================================================
//
// The three-dot button in the chat titlebar (visible via body.can-op) opens a
// menu with one checkbox: "فعال کردن چت عمومی".
//   • ON  → participants' messages are broadcast to the whole room.
//   • OFF → participants can only message the operators (private chat).
// The setting is stored on the server and broadcast with CTRL pubchat:0|1.

const chatMenuBtn = document.getElementById("btn-chat-menu");
if (chatMenuBtn) chatMenuBtn.innerHTML = SVG_MENU;

const chatSettingsMenu = createPopupMenu("chat-settings-menu");

function openChatSettingsMenuFor(btn) {
  chatSettingsMenu.open(btn, (menu) => {
    menu.appendChild(
      createCheckboxMenuItem(
        "فعال کردن چت عمومی",
        publicChat,
        (checked) => {
          togglePublicChat(checked);
        },
        SVG_CHAT,
      ),
    );
  });
}

if (chatMenuBtn) {
  chatMenuBtn.setAttribute("aria-haspopup", "menu");
  chatMenuBtn.setAttribute("aria-expanded", "false");
  chatMenuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openChatSettingsMenuFor(chatMenuBtn);
  });
}

// Reflect the publicChat flag in the titlebar (green dot-ish icon + text).
function syncPublicChatUI() {
  if (!chatMenuBtn) return;
  chatMenuBtn.classList.toggle("is-public", publicChat);
  setTitle(chatMenuBtn, publicChat ? "چت عمومی فعال است" : "چت خصوصی");
  const chatTypeTextEl = document.getElementById("chat-type-text");
  if (chatTypeTextEl) {
    chatTypeTextEl.textContent = publicChat ? "(عمومی)" : "(خصوصی)";
  }
}
syncPublicChatUI();

async function togglePublicChat(enabled) {
  chatSettingsMenu.close();

  const data = await postJSON(`/r/${group}/chat/public/`, { public: enabled });
  if (!data) return notify("خطا در تغییر وضعیت چت");

  publicChat = !!data.public;
  syncPublicChatUI();
  sc.chat("", "", `${CTRL}pubchat:${publicChat ? 1 : 0}`);
  notify(publicChat ? "چت عمومی فعال شد" : "چت به حالت خصوصی بازگشت");
}

// =============================================================================
// 20. MOBILE SIDEBAR — the slide-up drawer + unread badge
// =============================================================================
//
// On narrow screens (< 768px, see room.css) the sidebar is hidden and a
// button in the toolbar opens it as a drawer: .room gets the class
// "sidebar-open". On desktop the button is display:none and this never runs.

function setSidebar(open) {
  roomEl.classList.toggle("sidebar-open", open);
  sideBtn.classList.toggle("active", open);
  if (open) {
    if (unreadDot) unreadDot.hidden = true;
    chatLog.scrollTop = chatLog.scrollHeight; // scrolling doesn't work while the chat is hidden
  }
}

sideBtn?.addEventListener("click", () => setSidebar(!roomEl.classList.contains("sidebar-open")));

// Show the unread dot on the sidebar button (only meaningful while closed).
function markUnread() {
  if (unreadDot && !roomEl.classList.contains("sidebar-open")) unreadDot.hidden = false;
}

// Is this file id currently being presented? (used by the files list, section 21)
function isSharedFile(id) {
  return slots.has(id);
}

// =============================================================================
// 21. FILES — upload modal, files list, files menu
// =============================================================================
//
// Operators / presenters can upload files to the room. Uploaded files can
// then be "presented": see section 23 (they get a slot in the share area and
// every participant sees them).
//
//   POST /r/<group>/files/upload/        multipart upload (XHR → progress bar)
//   GET  /r/<group>/files/               list of files
//   POST /r/<group>/files/<id>/delete/   delete a file
//   POST /r/<group>/files/<id>/present/  start presenting (section 23)
//
// Allowed extensions + max size come from the server-rendered page.

const maxFileSizeEl = document.getElementById("room-max-file-size");
const MAX_MB = maxFileSizeEl ? JSON.parse(maxFileSizeEl.textContent) : 100;
const MAX_BYTES = MAX_MB * 1024 * 1024;

const ALLOWED_EXTS = new Set([
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "svg",
  "mp4",
  "webm",
  "ogg",
  "mov",
  "mkv",
  "mp3",
  "wav",
  "m4a",
  "oga",
  "pdf",
]);

// One colour per file family: used by the little document icon.
const FILE_TYPE_COLORS = {
  image: "#10b981",
  video: "#3b82f6",
  audio: "#8b5cf6",
  pdf: "#ef4444",
};

// A small document SVG tinted with the colour of the file type.
function docIcon(type) {
  const c = FILE_TYPE_COLORS[type] || "#6b7280";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="20" height="20" fill="${c}"><path d="M4 0h5.293A1 1 0 0 1 10 .293L13.707 4a1 1 0 0 1 .293.707V14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V2a2 2 0 0 1 2-2m5.5 1.5v2a1 1 0 0 0 1 1h2z"/></svg>`;
}

// "pdf" → "pdf" (type family) — drives the icon colour and the viewer choice.
function typeFromExt(ext) {
  if (["jpg", "jpeg", "png", "gif", "webp", "svg"].includes(ext)) return "image";
  if (["mp4", "webm", "ogg", "mov", "mkv"].includes(ext)) return "video";
  if (["mp3", "wav", "m4a", "oga"].includes(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  return "";
}

// ── Modals: shared wiring ────────────────────────────────────────────────────
// Every modal closes on: a [data-close] button, a click on the dark backdrop,
// and the Escape key. (openModal()/closeModal()/wireModal() live in section 02.)

const uploadModal = document.getElementById("upload-modal");
const filesModal = document.getElementById("files-modal");
wireModal(uploadModal);
wireModal(filesModal);

// ── Upload modal ─────────────────────────────────────────────────────────────

const dropzone = document.getElementById("dropzone");
const fileInput = document.getElementById("file-input");
const filePreview = document.getElementById("file-preview");
const uploadSubmit = document.getElementById("upload-submit");
const uploadProgress = document.getElementById("upload-progress");
const uploadBar = uploadProgress?.querySelector(".upload-bar");

let selectedFile = null; // the File object waiting to be uploaded

// Validate the chosen file and render the little preview (or the error).
function setSelectedFile(file) {
  selectedFile = null;
  uploadSubmit.disabled = true;
  filePreview.hidden = true;
  filePreview.innerHTML = "";
  filePreview.classList.remove("error");

  if (!file) return;

  const ext = extOf(file.name);
  if (!ALLOWED_EXTS.has(ext)) {
    filePreview.hidden = false;
    filePreview.classList.add("error");
    filePreview.innerHTML = `<div class="file-info"><strong>نوع فایل پشتیبانی نمی‌شود</strong><span>${file.name}</span></div>`;
    return;
  }
  if (file.size > MAX_BYTES) {
    filePreview.hidden = false;
    filePreview.classList.add("error");
    filePreview.innerHTML = `<div class="file-info"><strong>فایل خیلی بزرگ است</strong><span>${fmtSize(file.size)} — حداکثر ${MAX_MB} مگابایت</span></div>`;
    return;
  }

  selectedFile = file;
  const type = typeFromExt(ext);

  filePreview.hidden = false;
  filePreview.innerHTML = `
    <span class="file-icon">${docIcon(type)}</span>
    <div class="file-info">
      <strong></strong>
      <span>${fmtSize(file.size)}</span>
    </div>
    <button type="button" class="remove-file" aria-label="حذف انتخاب">×</button>
  `;
  filePreview.querySelector("strong").textContent = file.name; // safe text set (no HTML injection)
  filePreview.querySelector(".remove-file").addEventListener("click", (e) => {
    e.preventDefault();
    fileInput.value = "";
    setSelectedFile(null);
  });

  uploadSubmit.disabled = false;
}

// drag & drop onto the dropzone
dropzone?.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("drag-over");
});
dropzone?.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
dropzone?.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("drag-over");
  const f = e.dataTransfer?.files?.[0];
  if (f) setSelectedFile(f);
});

fileInput?.addEventListener("change", () => {
  setSelectedFile(fileInput.files?.[0] || null);
});

// Upload with XMLHttpRequest instead of fetch: XHR is the easy way to get
// upload PROGRESS events (fetch has no upload progress in most browsers).
function uploadFileXHR(file) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append("file", file);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/r/${group}/files/upload/`);
    xhr.setRequestHeader("X-CSRFToken", csrf());

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable || !uploadBar) return;
      uploadBar.style.width = `${Math.round((ev.loaded / ev.total) * 100)}%`; // live width = progress
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(data || { error: "خطای سرور" });
    };
    xhr.onerror = () => reject({ error: "خطای شبکه" });
    xhr.send(fd);
  });
}

uploadSubmit?.addEventListener("click", async () => {
  if (!selectedFile) return;
  uploadSubmit.disabled = true;
  uploadProgress.hidden = false;
  if (uploadBar) uploadBar.style.width = "0%";

  try {
    await uploadFileXHR(selectedFile);
    notify("فایل با موفقیت آپلود شد");

    // Reset & close
    fileInput.value = "";
    setSelectedFile(null);
    uploadProgress.hidden = true;
    if (uploadBar) uploadBar.style.width = "0%";
    closeModal(uploadModal);
  } catch (err) {
    const msg =
      err?.error === "file too large"
        ? `فایل بزرگ‌تر از حد مجاز است (حداکثر ${err.max_mb} مگابایت)`
        : err?.error === "unsupported file type"
          ? "نوع فایل پشتیبانی نمی‌شود"
          : "خطا در آپلود فایل";
    notify(msg);
    uploadProgress.hidden = true;
    uploadSubmit.disabled = false;
  }
});

// ── Files list modal ─────────────────────────────────────────────────────────

const filesListEl = document.getElementById("files-list");
const filesEmptyEl = document.getElementById("files-empty");

// One row of the files list: icon, name, size+date, then three actions:
//   👁 preview (new tab)   ▶ present to everyone   🗑 delete
function buildFileRow(f) {
  const row = document.createElement("div");
  row.className = "file-row";
  row.dataset.id = f.id;

  const icon = document.createElement("div");
  icon.className = "file-icon";
  icon.innerHTML = docIcon(f.type);
  row.appendChild(icon);

  const info = document.createElement("div");
  info.className = "file-info";
  const name = document.createElement("strong");
  name.textContent = f.name;
  const meta = document.createElement("small");
  const fileSize = document.createElement("span");
  const fileDate = document.createElement("span");
  fileSize.textContent = `${fmtSize(f.size)}`;
  fileDate.textContent = `${fmtDateTime(f.uploaded_at)}`;
  meta.append(fileSize, fileDate);
  info.append(name, meta);
  row.appendChild(info);

  const actions = document.createElement("div");
  actions.className = "file-actions";

  // Preview → open in new tab
  const previewBtn = document.createElement("button");
  previewBtn.type = "button";
  previewBtn.className = "file-action-btn";
  setTitle(previewBtn, "پیش‌نمایش");
  previewBtn.innerHTML = ICON_PREVIEW;
  previewBtn.addEventListener("click", () => {
    window.open(f.url, "_blank", "noopener,noreferrer");
  });
  actions.appendChild(previewBtn);

  // Present → adds one more item to the share row (nothing already shared closes)
  const presentBtn = document.createElement("button");
  presentBtn.type = "button";
  presentBtn.className = "file-action-btn";
  const shared = isSharedFile(f.id);
  setTitle(presentBtn, shared ? "در حال ارائه — نمایش" : "ارائه به همه");
  presentBtn.innerHTML = ICON_PRESENT;
  presentBtn.classList.toggle("is-shared", shared); // green tint: see room.css
  presentBtn.addEventListener("click", () => {
    startPresentation(f);
    closeModal(filesModal);
  });
  actions.appendChild(presentBtn);

  // Delete → only this file's item goes away
  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "file-action-btn danger";
  setTitle(deleteBtn, "حذف");
  deleteBtn.innerHTML = ICON_DELETE;
  deleteBtn.addEventListener("click", async () => {
    if (!confirm(`آیا از حذف «${f.name}» اطمینان دارید؟`)) return;

    const res = await fetch(`/r/${group}/files/${f.id}/delete/`, {
      method: "POST",
      headers: { "X-CSRFToken": csrf() },
    }).catch(() => null);
    if (!res || !res.ok) return notify("خطا در حذف فایل");

    const data = await res.json();

    // if the file was being presented, take its slot off the stage too
    // (skipBackend: the server already stopped the presentation → don't POST twice)
    if (isSharedFile(f.id)) removeFile(f.id, { skipBackend: !!data.was_presenting });

    notify("فایل حذف شد");
    row.remove();
    if (!filesListEl.children.length) filesEmptyEl.hidden = false;
  });
  actions.appendChild(deleteBtn);

  row.appendChild(actions);
  return row;
}

async function loadFiles() {
  if (!filesListEl) return;
  filesListEl.replaceChildren();
  filesEmptyEl.hidden = true;

  let files = [];
  try {
    const r = await fetch(`/r/${group}/files/`);
    if (!r.ok) throw new Error();
    const data = await r.json();
    files = data.files || [];
  } catch {
    notify("خطا در دریافت فایل‌ها");
    return;
  }

  if (!files.length) {
    filesEmptyEl.hidden = false;
    return;
  }

  for (const f of files) filesListEl.appendChild(buildFileRow(f));
}

// ── Files menu (the toolbar 📁 button) ───────────────────────────────────────
// Two entries: list uploaded files, or open the upload modal.

const filesMenu = createPopupMenu("files-menu");

function openFilesMenuFor(btn) {
  filesMenu.open(btn, (menu) => {
    menu.appendChild(
      createMenuItem("لیست فایل‌ها آپلود شده", {
        icon: SVG_FOLDER,
        onClick: (e) => {
          e.stopPropagation();
          filesMenu.close();
          openModal(filesModal);
          loadFiles();
        },
      }),
    );

    menu.appendChild(
      createMenuItem("آپلود فایل جدید", {
        icon: SVG_UPLOAD,
        onClick: (e) => {
          e.stopPropagation();
          filesMenu.close();
          openModal(uploadModal);
        },
      }),
    );
  });
}

document.getElementById("btn-files")?.addEventListener("click", (e) => {
  e.stopPropagation();
  openFilesMenuFor(e.currentTarget);
});

// =============================================================================
// 22. RECORDING — private class recording, recording menu, recordings list
// =============================================================================
//
// "Recording" here is a PRIVATE recording made by the operator's browser (it
// is NOT a server-side Galene recording):
//
//   1. captureDisplay() grabs the operator's screen (the same picker as
//      screen sharing; if a share is already running its video track is cloned).
//   2. All audio (my microphone + every remote microphone) is mixed into one
//      WebAudio destination node → "one stable audio mix". (Otherwise each
//      new mic joining mid-recording would break the audio track.)
//   3. MediaRecorder encodes screen + mix. It emits a WebM byte stream in
//      chunks; each chunk is uploaded to the server in order (index 0,1,2…).
//      Chunks are slices of ONE stream — not standalone files — so the server
//      concatenates them back at the end.
//   4. POST …/recording/session/        start a recording session → session_id
//      POST …/recording/upload/         one chunk (multipart)
//      POST …/recording/session/stop/   done → server assembles the video
//      GET  …/recording/session/status/ polls "is the file ready yet?"
//
// Everything is written so that losing one chunk (network hiccup) stops the
// recording cleanly instead of producing a silently broken video.

let recStartedAt = null; // Date.now() when recording started (for the timer)
let recTimerInterval = null; // setInterval id of the 1-second timer
let privateRec = null; // the live recording session object, or null

// ── The audio mix ────────────────────────────────────────────────────────────
// Creates one MediaStreamAudioDestinationNode (`r.mix`) and connects to it a
// MediaStreamAudioSourceNode for every live audio track we can find. Re-run
// whenever tracks appear/disappear so the mix always mirrors reality.
function syncRecordingAudio() {
  const r = privateRec;
  if (!r?.mix || r.stopping) return;

  // every live audio track: my mic + all incoming streams that carry sound
  const tracks = new Set();
  for (const up of [micStream, ...incomingAudio]) {
    for (const t of up?.stream?.getAudioTracks() || []) {
      if (t.readyState === "live") tracks.add(t);
    }
  }

  // disconnect sources whose track is gone
  for (const [t, source] of r.sources) {
    if (!tracks.has(t)) {
      source.disconnect();
      r.sources.delete(t);
    }
  }
  // connect sources for tracks we have not wired yet
  for (const t of tracks) {
    if (r.sources.has(t)) continue;
    const source = r.ctx.createMediaStreamSource(new MediaStream([t]));
    source.connect(r.mix);
    r.sources.set(t, source);
  }
}

// POST one recording API call (FormData). Retries twice on network/5xx
// errors; gives up immediately on a 4xx (permanent error).
async function recordingPost(path, fields) {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.append(k, v);

  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`/r/${group}/recording/${path}/`, {
        method: "POST",
        headers: { "X-CSRFToken": csrf() },
        body: data,
        signal: AbortSignal.timeout(30000),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || !result.session_id) {
        throw Object.assign(new Error(result.message || `HTTP ${res.status}`), {
          permanent: res.status < 500, // 4xx → do not retry
        });
      }
      return result;
    } catch (err) {
      if (err.permanent || attempt >= 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

// Queue one MediaRecorder chunk for upload. Chunks upload strictly in order
// (promise chain on r.upload) and big chunks are split into ≤900 kB pieces.
// Timeslices from one MediaRecorder form ONE WebM byte stream, not standalone
// files — the server joins the pieces by index.
function queueRecordingData(r, blob) {
  if (!blob.size || r.failed) return;
  r.pending += blob.size;

  r.upload = r.upload
    .then(async () => {
      if (r.failed) return;
      for (let i = 0; i < blob.size; i += 900000) {
        await recordingPost("upload", {
          session_id: r.id,
          index: r.count,
          file: blob.slice(i, i + 900000),
        });
        r.count++;
      }
      r.pending -= blob.size;
    })
    .catch((err) => {
      r.failed = err;
      stopPrivateRecording(); // one failed chunk = stop cleanly, never a broken file
    });

  // If the upload is hopelessly behind (64 MB queued), stop instead of
  // recording hours of video that can never be uploaded.
  if (r.pending > 64000000) {
    notify("سرعت ارسال پایین است؛ ضبط متوقف شد", "warn");
    stopPrivateRecording();
  }
}

// Developer tuning: capture targets and encoder bitrates for all recordings.
const RECORDING_SETTINGS = Object.freeze({
  width: 1920,
  height: 1080,
  fps: 7, // screen content needs very few frames per second
  video: 720_000, // bits per second
  audio: 48000,
});

// Turn the settings into getUserMedia-style constraints.
// strict=true → "ideal + max" (asked of the browser); false → "ideal" only
// (used as a looser fallback when the browser refuses mandatory limits).
function recordingLimits(profile, strict = true) {
  const limit = (n) => (strict ? { ideal: n, max: n } : { ideal: n });
  return {
    width: limit(profile.width),
    height: limit(profile.height),
    frameRate: limit(profile.fps),
  };
}

// Apply the recording quality to the captured screen track. Some browsers
// reject mandatory display limits, so we try three constraint flavours in
// order of strictness. Warns when the result is still above the target.
async function configureRecordingVideo(track, profile) {
  const limits = recordingLimits(profile);

  for (const constraints of [
    limits,
    { ...recordingLimits(profile, false), frameRate: limits.frameRate },
    recordingLimits(profile, false),
  ]) {
    try {
      await track.applyConstraints(constraints);
      break;
    } catch (err) {
      if (track.readyState !== "live") throw err;
      console.warn("Display constraints unavailable", err.name);
    }
  }

  if ("contentHint" in track) track.contentHint = "detail"; // keep screen text sharp

  const { width, height, frameRate } = track.getSettings();
  console.info("Recording capture", { width, height, frameRate });
  if (width > profile.width || height > profile.height || frameRate > profile.fps + 0.1) {
    notify("مرورگر محدودیت کیفیت ضبط را کامل اعمال نکرد؛ مصرف منابع ممکن است بیشتر شود", "warn");
  }
}

// After "stop", the server still has to assemble the chunks. Poll the status
// endpoint for up to a minute and tell the user when the file is ready.
async function watchRecordingPublication(id) {
  // The status endpoint returns only the latest session in this room.
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    try {
      const response = await fetch(`/r/${group}/recording/session/status/`, {
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return;
      const result = await response.json();
      if (result.session_id !== id) return; // another session took over
      if (result.saved) return notify("فایل ضبط آماده شد", "ok");
      if (result.state === "failed") return notify("پردازش فایل ضبط ناموفق بود", "error");
    } catch (_) {
      return;
    }
  }
}

// Start recording. The session object `r` collects everything the stop path
// needs, so an interrupted start can still clean up after itself.
async function startPrivateRecording() {
  if (privateRec) return;
  const r = (privateRec = { sources: new Map(), count: 0, pending: 0, upload: Promise.resolve() });
  recBtn.disabled = true;

  try {
    // pick a WebM codec the browser supports
    const mimeType = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus"].find((type) =>
      window.MediaRecorder?.isTypeSupported(type),
    );
    if (!mimeType) throw new Error("مرورگر از ضبط WebM پشتیبانی نمی‌کند");

    r.ctx = new AudioContext();
    const resumed = r.ctx.resume(); // must be resumed inside the click gesture
    const profile = RECORDING_SETTINGS;

    r.display = await captureDisplay(screenStream?.stream, profile); // clone the share, or ask for a screen
    await resumed;
    if (!joined || manualLeave || r.cancelled) throw new Error("ضبط لغو شد");

    const video = r.display.getVideoTracks()[0];
    r.mix = r.ctx.createMediaStreamDestination();

    // Keep audio timestamps running even while all microphones are off.
    const silence = r.ctx.createConstantSource();
    silence.offset.value = 0;
    silence.connect(r.mix);
    silence.start();

    syncRecordingAudio(); // attach the mics that exist right now

    await configureRecordingVideo(video, profile);
    if (r.cancelled || video.readyState !== "live") throw new Error("ضبط لغو شد");

    const media = new MediaStream([video, ...r.mix.stream.getAudioTracks()]);
    const recorder = (r.recorder = new MediaRecorder(media, {
      mimeType,
      videoBitsPerSecond: profile.video,
      audioBitsPerSecond: profile.audio,
    }));

    console.info(
      "Recording encoder",
      recorder.mimeType,
      recorder.videoBitsPerSecond,
      recorder.audioBitsPerSecond,
    );

    recorder.ondataavailable = (e) => queueRecordingData(r, e.data);
    recorder.onerror = (e) => {
      r.failed = e.error;
      stopPrivateRecording();
    };
    r.done = new Promise((resolve) => {
      recorder.onstop = () => {
        resolve();
        stopPrivateRecording();
      };
    });

    // create the server-side session BEFORE the first chunk is produced
    const session = await recordingPost("session", { token: crypto.randomUUID() });
    r.id = session.session_id;

    if (!joined || !canOp || r.cancelled || video.readyState !== "live")
      throw new Error("ضبط لغو شد");

    // if the shared screen is closed from the browser bar → stop recording
    video.onended = () => stopPrivateRecording();

    recorder.start(2000); // emit a chunk every 2 seconds
    r.started = true;
    r.timer = setInterval(syncRecordingAudio, 5000); // fallback for missed track events

    setRecording(true); // button state + timer
    recBtn.disabled = false;
    notify("ضبط شروع شد", "info");
  } catch (err) {
    if (err.name !== "NotAllowedError") notify(err.message || "شروع ضبط ناموفق بود", "error");
    r.startFailed = true;
    await stopPrivateRecording();
  }
}

// Stop recording: recorder → wait for the last chunk → finish the session →
// let the server assemble → poll for the result.
// Returns a promise that resolves when the whole cleanup has finished
// (doLeave / closeRoom / onclose await it).
async function stopPrivateRecording() {
  const r = privateRec;
  if (!r) return;
  if (r.stopping) return r.stopping; // already stopping → same promise

  // still starting up: just flag it, the start path will notice and clean up
  if (!r.started && !r.startFailed) {
    r.cancelled = true;
    return new Promise((resolve) => (r.waiters ||= []).push(resolve));
  }

  recBtn.disabled = true;
  recBtn.title = "در حال آماده سازی فایل ضبط شده";
  setRecording(false);

  // Inform the user immediately that stop was registered and backlog is draining
  notify("در حال آماده سازی فایل ضبط شده", "info");

  r.stopping = Promise.resolve()
    .then(async () => {
      clearInterval(r.timer);
      if (r.started && r.recorder.state !== "inactive") r.recorder.stop();
      r.sources.clear();
      r.display?.getTracks().forEach((t) => t.stop());
      r.ctx?.close().catch(() => {});

      if (r.started) await r.done; // waits for recorder.onstop (with its last chunk)
      await r.upload; // Drains remaining chunk queue

      if (r.id) {
        await recordingPost("session/stop", { session_id: r.id, count: r.count });
        if (r.failed || !r.count) throw r.failed || new Error("empty recording");

        notify("ارسال ضبط تمام شد؛ فایل در حال پردازش است", "info");
        void watchRecordingPublication(r.id);
      }
    })
    .catch((err) => {
      console.error("Recording failed", err);
      notify("ذخیره کامل ضبط ناموفق بود؛ فهرست ضبط‌ها را بررسی کنید", "error");
    })
    .finally(() => {
      privateRec = null;
      recBtn.disabled = false;
      recBtn.title = "ضبط کلاس";
      r.waiters?.forEach((resolve) => resolve());
    });
  return r.stopping;
}

// Warn before closing/refreshing the tab while a recording is running.
window.addEventListener("beforeunload", (e) => {
  if (privateRec) {
    e.preventDefault();
    e.returnValue = true;
  }
});

// ── Recording timer ("● 00:00:00" next to the record button) ─────────────────
// The element is created on first use and remembered in recTimerEl.

let recTimerEl = null;

function ensureRecTimerEl() {
  if (recTimerEl && recTimerEl.isConnected) return recTimerEl;
  if (!recTimerEl) {
    recTimerEl = document.createElement("span");
    recTimerEl.id = "rec-timer";
    recTimerEl.className = "rec-timer";
    recTimerEl.textContent = "00:00:00";
  }
  const btn = document.getElementById("btn-record") || recBtn;
  if (btn && btn.parentNode) btn.parentNode.insertBefore(recTimerEl, btn.nextSibling);
  return recTimerEl;
}

function updateRecTimer() {
  if (!recTimerEl || !recStartedAt) return;
  recTimerEl.textContent = fmtElapsed(Date.now() - recStartedAt);
}

function startRecTimer() {
  if (recTimerInterval) return;
  updateRecTimer();
  recTimerInterval = setInterval(updateRecTimer, 1000);
}

function stopRecTimer() {
  if (recTimerInterval) {
    clearInterval(recTimerInterval);
    recTimerInterval = null;
  }
  if (recTimerEl) recTimerEl.hidden = true;
}

function isRecordingNow() {
  return !!privateRec?.started && !privateRec.stopping;
}

// Reflect the recording state on the button (+ timer). Called from
// start/stopPrivateRecording and from renderUsers().
function setRecording(on) {
  const btn = document.getElementById("btn-record") || recBtn;
  btn.classList.toggle("active", on); // room.css: red + blinking (rec-blink)
  setTitle(btn, on ? "توقف ضبط" : "ضبط کلاس");

  if (on) {
    const el = ensureRecTimerEl();
    el.hidden = false; // CSS: #rec-timer:not([hidden]) { display:inline-flex }
    if (!recStartedAt) recStartedAt = Date.now();
    updateRecTimer();
    startRecTimer();
  } else {
    stopRecTimer();
    if (recTimerEl) recTimerEl.hidden = true;
    recStartedAt = null;
  }
}

// ── Recording menu (the ⏺ button in the header) ──────────────────────────────
// Two entries: the list of past recordings, and start/stop now.

const recordMenu = createPopupMenu("record-menu");

function openRecordMenuFor(btn) {
  recordMenu.open(btn, (menu) => {
    menu.appendChild(
      createMenuItem("لیست ویدیوهای ضبط شده", {
        icon: SVG_FILM,
        onClick: (e) => {
          e.stopPropagation();
          recordMenu.close();
          openModal(recordingsModal);
          loadRecordings();
        },
      }),
    );

    const recordingNow = isRecordingNow();
    menu.appendChild(
      createMenuItem(recordingNow ? "توقف ضبط" : "شروع ضبط کلاس", {
        danger: recordingNow,
        icon: recordingNow ? SVG_STOP : SVG_RECORD,
        onClick: async (e) => {
          e.stopPropagation();
          recordMenu.close();
          if (privateRec) await stopPrivateRecording();
          else if (joined && canOp && allowRecording) await startPrivateRecording();
          else notify("اجازه ضبط ندارید");
        },
      }),
    );
  });
}

recBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  openRecordMenuFor(recBtn);
});
setRecording(isRecordingNow()); // initial state (not recording)

// ── Recordings list modal ────────────────────────────────────────────────────

const recordingsModal = document.getElementById("recordings-modal");
const recordingsListEl = document.getElementById("recordings-list");
const recordingsEmptyEl = document.getElementById("recordings-empty");
wireModal(recordingsModal);

// One row: 🎬 name, date + size, then play / download / copy-link / delete.
function buildRecordingRow(rec) {
  const row = document.createElement("div");
  row.className = "file-row";
  row.dataset.id = rec.id;

  const icon = document.createElement("div");
  icon.className = "file-icon";
  icon.innerHTML = docIcon("video");
  row.appendChild(icon);

  const info = document.createElement("div");
  info.className = "file-info";
  const name = document.createElement("strong");
  name.textContent = rec.name;
  const meta = document.createElement("small");
  const recDate = document.createElement("span");
  recDate.textContent = `${fmtDateTime(rec.uploaded_at)}`;
  const recSize = document.createElement("span");
  recSize.textContent = `${fmtSize(rec.size)}`;
  meta.append(recDate, recSize);
  info.append(name, meta);
  row.appendChild(info);

  const actions = document.createElement("div");
  actions.className = "file-actions";

  // Play → opens the video in a new tab, the browser plays it
  const playBtn = document.createElement("button");
  playBtn.type = "button";
  playBtn.className = "file-action-btn";
  setTitle(playBtn, "پخش");
  playBtn.innerHTML = ICON_PLAY;
  playBtn.addEventListener("click", () => {
    window.open(rec.url, "_blank", "noopener,noreferrer");
  });
  actions.appendChild(playBtn);

  // Download
  const dlBtn = document.createElement("button");
  dlBtn.type = "button";
  dlBtn.className = "file-action-btn";
  setTitle(dlBtn, "دانلود");
  dlBtn.innerHTML = ICON_DOWNLOAD;
  dlBtn.addEventListener("click", () => {
    downloadURL(rec.url, rec.name || "");
  });
  actions.appendChild(dlBtn);

  // Copy link → paste it in chat to share with participants
  const linkBtn = document.createElement("button");
  linkBtn.type = "button";
  linkBtn.className = "file-action-btn";
  setTitle(linkBtn, "کپی لینک دانلود");
  linkBtn.innerHTML = ICON_LINK;
  linkBtn.addEventListener("click", async () => {
    const link = new URL(rec.url, location.origin).href;
    try {
      await navigator.clipboard.writeText(link);
      notify("لینک دانلود کپی شد", "success");
    } catch {
      notify("کپی لینک ممکن نشد");
    }
  });
  actions.appendChild(linkBtn);

  // Delete
  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "file-action-btn danger";
  setTitle(delBtn, "حذف");
  delBtn.innerHTML = ICON_DELETE;
  delBtn.addEventListener("click", async () => {
    if (!confirm(`آیا از حذف «${rec.name}» اطمینان دارید؟`)) return;

    const res = await fetch(`/r/${group}/recording/${rec.id}/delete/`, {
      method: "POST",
      headers: { "X-CSRFToken": csrf() },
    }).catch(() => null);
    if (!res || !res.ok) return notify("خطا در حذف ویدیو");

    notify("ویدیو حذف شد");
    row.remove();
    if (!recordingsListEl.children.length) recordingsEmptyEl.hidden = false;
  });
  actions.appendChild(delBtn);

  row.appendChild(actions);
  return row;
}

async function loadRecordings() {
  if (!recordingsListEl) return;
  recordingsListEl.replaceChildren();
  recordingsEmptyEl.hidden = true;

  let recs = [];
  try {
    const r = await fetch(`/r/${group}/recording/`);
    if (!r.ok) throw new Error();
    recs = (await r.json()).recordings || [];
  } catch {
    notify("خطا در دریافت ویدیوهای ضبط شده");
    return;
  }

  if (!recs.length) {
    recordingsEmptyEl.hidden = false;
    return;
  }

  for (const rec of recs) recordingsListEl.appendChild(buildRecordingRow(rec));
}

// =============================================================================
// 23. PRESENTATION — the share area: one slot per shared file + viewers
// =============================================================================
//
// The share area (.room-share) is the big stage. It is a flex row that holds
// whatever is being shown: screen shares, the whiteboard, promoted cameras
// and — the subject of this section — PRESENTATION SLOTS.
//
//   A "slot" = one file that is currently being presented. Several files can
//   be presented at once; flexbox lays the slots out side by side (a column on
//   mobile). Every slot is:  .presentation-overlay > .presentation-content + a
//   stop button. Inside .presentation-content sits a VIEWER:
//
//     createImageViewer  →  an <img>
//     createMediaViewer  →  <video> / <audio>, play/pause/seek synced to all
//     createPdfViewer    →  PDF.js, lazy canvas rendering, synced page/zoom
//
// Two transport channels carry the presentation state:
//
//   • usermessage channel: "present-add", "present-remove", "present-set",
//     "present-stop", "present-sync" — structured, used to announce slots and
//     to sync the per-file view (PDF page/zoom, media time).
//   • chat channel: "present:<encoded json>" / "present:stop" — the original
//     single-file signalling; startPresentation()/stopPresentation() at the
//     end of this section still use it so all clients agree.
//
// Both paths call the same addFile() / removeFile() / renderPresentation().

const slotTemplate = document.getElementById("presentation-overlay");
if (slotTemplate) {
  slotTemplate.hidden = true;
  slotTemplate.style.display = "none"; // .presentation-overlay sets display:flex, which beats [hidden]
}

const PDFJS_BASE = window.PDFJS_BASE || "/static/vendor/pdfjs/";
const PRESENT_KEY = `xroom:present:${group}`; // saved set of presented files (operator refresh)
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 1.25;
const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(z) || 1));

const slots = new Map(); // file id → { file, el, content, stop, viewer }
let activeId = null; // last slot the operator touched → keyboard target
let renderedAsOp = null; // were the slots built for operator or viewer? (stop buttons differ)
let anchorId = null; // the file the backend remembers; bootstraps a fresh join
let orderIds = null; // viewer: the order the operator announced
let presentSaveTimer = null; // debounce for persistPresent()
let focusedSlotId = null; // LOCAL view: this slot fills the whole stage, siblings hidden

const slotView = (s) => s.viewer?.state?.() || s.file.view || null;

// ---- persistence: the set + per-file view survive the operator's refresh ----

function persistPresent() {
  if (!canOp) return;
  try {
    localStorage.setItem(
      PRESENT_KEY,
      JSON.stringify({
        anchorId,
        files: [...slots.values()].map((s) => ({ ...s.file, view: slotView(s) })),
      }),
    );
  } catch {}
}

function savePresentSoon() {
  clearTimeout(presentSaveTimer);
  presentSaveTimer = setTimeout(persistPresent, 500);
}

function readPresent() {
  try {
    return JSON.parse(localStorage.getItem(PRESENT_KEY)) || null;
  } catch {
    return null;
  }
}

function forgetPresent() {
  try {
    localStorage.removeItem(PRESENT_KEY);
  } catch {}
}

// ---- transport (usermessage channel) ---------------------------------------

function sendPresentSync(value, dest = "") {
  if (typeof sc.userMessage === "function") sc.userMessage("present-sync", dest, value);
  else
    sc.send({
      type: "usermessage",
      source: sc.id,
      dest,
      privileged: true,
      kind: "present-sync",
      value,
    });
}

function sendPresentMsg(kind, value, dest = "") {
  if (typeof sc.userMessage === "function") sc.userMessage(kind, dest, value);
  else sc.send({ type: "usermessage", source: sc.id, dest, privileged: true, kind, value });
}

// Send the current view of ONE slot (PDF page/zoom, media time, …) to everyone.
function broadcastSlot(s) {
  if (!canOp || !s) return;
  const v = slotView(s);
  if (!v) return;
  sendPresentSync({ id: s.file.id, ...v });
  s.file.view = v;
  savePresentSoon();
}

// Tell one user (a late joiner) — or everyone — the whole set of slots.
function announceSlots(dest = "") {
  if (!canOp || !slots.size) return;
  sendPresentMsg("present-set", { ids: [...slots.keys()] }, dest);
  for (const s of slots.values()) {
    const v = slotView(s);
    sendPresentMsg("present-add", { ...s.file, view: v }, dest);
    if (v) sendPresentSync({ id: s.file.id, ...v }, dest);
    sendAllAnnots(s, dest); // operator markup (PDF pages / image)
  }
}

// ---- one item in .room-share, cloned from the markup you already have ------

function makeSlotEl() {
  let el;
  if (slotTemplate) {
    el = slotTemplate.cloneNode(true);
    el.removeAttribute("id");
    el.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    // Clear the cloned inline "display: none" so the CSS class (.presentation-overlay) can take over
    el.style.display = "";
  } else {
    el = document.createElement("div");
    el.className = "presentation-overlay";
  }
  el.hidden = false;

  // The template is reused for every slot, so make sure the content exists even
  // if the markup in room.html changes.
  let content = el.querySelector(".presentation-content");
  if (!content) {
    content = document.createElement("div");
    content.className = "presentation-content";
    el.appendChild(content);
  }

  // One small floating toolbar per slot (top-inline-start corner). Every slot
  // action lives here so more can be added later: fullscreen (every user,
  // local view state) and stop presenting (operators only).
  let toolbar = el.querySelector(".presentation-toolbar");
  if (!toolbar) {
    toolbar = document.createElement("div");
    toolbar.className = "presentation-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "ابزارهای ارائه");
    el.appendChild(toolbar);
  }

  let stop = toolbar.querySelector(".presentation-stop") || el.querySelector(".presentation-stop");
  if (!stop) {
    stop = document.createElement("button");
    stop.type = "button";
  }
  stop.className = "presentation-stop";
  stop.innerHTML = SVG_STOP_PRESENT;
  if (stop.parentElement !== toolbar) toolbar.appendChild(stop);

  let fs = toolbar.querySelector(".presentation-fs");
  if (!fs) {
    fs = document.createElement("button");
    fs.type = "button";
    fs.className = "presentation-fs";
    fs.setAttribute("aria-pressed", "false");
    fs.innerHTML =
      `<span class="pres-fs-enter" aria-hidden="true">${SVG_EXPAND}</span>` +
      `<span class="pres-fs-exit" aria-hidden="true">${SVG_COMPRESS}</span>`;
    toolbar.insertBefore(fs, stop);
  }
  return el;
}

// Operators see a stop button and can interact with the content; viewers can
// only look (pointer events off, see room.css → .presentation-content.viewer).
function applySlotRole(s) {
  if (s.stop) {
    s.stop.hidden = !canOp; // CSS: .presentation-stop[hidden] { display:none }
    setTitle(s.stop, "توقف این ارائه");
  }
  s.content.classList.toggle("viewer", !canOp);
}

// ── Per-slot fullscreen ("focus") toggle ─────────────────────────────────────
//
// Like the whiteboard's focus mode, this is a LOCAL view preference: never
// broadcast, needs no permission, so every user can use it. While a slot is
// focused, .slot-focused on .room-share hides every other stage child (other
// files, the whiteboard, screen shares, promoted cams) with CSS — nothing is
// removed — and the slot grows to fill .room-share. Toggling again restores
// the previous split layout.

function syncSlotFsBtn(s) {
  if (!s?.fs) return;
  const on = focusedSlotId === s.file.id;
  s.fs.classList.toggle("is-focused", on);
  s.fs.setAttribute("aria-pressed", String(on));
  setTitle(
    s.fs,
    on ? "خروج از حالت تمام‌صفحه و نمایش سایر محتوا" : "تمام‌صفحه کردن فایل در فضای اشتراک‌گذاری",
  );
}

function setSlotFocused(id) {
  if (!shareArea) return;
  if (id && !slots.has(id)) id = null;
  if (focusedSlotId === id) {
    const same = slots.get(id);
    if (same) syncSlotFsBtn(same);
    return;
  }

  const prev = slots.get(focusedSlotId);
  focusedSlotId = id || null;
  if (prev) {
    prev.el.classList.remove("is-focused");
    syncSlotFsBtn(prev);
  }

  const cur = slots.get(focusedSlotId);
  if (cur) {
    cur.el.classList.add("is-focused");
    syncSlotFsBtn(cur);
    // Only one stage item can own the stage: drop whiteboard focus if active.
    if (wbFocused) setWbFocused(false);
  }
  shareArea.classList.toggle("slot-focused", !!cur);
}

// Re-append the slots in the order the operator announced (viewers only).
function applyOrder() {
  if (!orderIds) return;
  for (const id of orderIds) {
    const s = slots.get(id);
    if (s) shareArea.appendChild(s.el);
  }
}

// Create the slot (element + viewer) for one file and show it.
function addFile(file, { broadcast = true, view = null } = {}) {
  if (!shareArea || slots.has(file.id)) return;

  const el = makeSlotEl();
  const s = {
    file: {
      id: file.id,
      name: file.name,
      url: file.url,
      type: file.type,
      view: view || file.view || null,
    },
    el,
    content: el.querySelector(".presentation-content"),
    stop: el.querySelector(".presentation-stop"),
    fs: el.querySelector(".presentation-fs"),
    viewer: null, // filled in right below
  };

  s.stop.addEventListener("click", () => removeFile(s.file.id));
  s.fs.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setSlotFocused(focusedSlotId === s.file.id ? null : s.file.id);
  });
  el.addEventListener("pointerdown", () => (activeId = s.file.id));
  el.addEventListener("focusin", () => (activeId = s.file.id));

  shareArea.appendChild(el);
  slots.set(s.file.id, s);

  // pick the viewer for this file type
  if (s.file.type === "pdf") s.viewer = createPdfViewer(s);
  else if (s.file.type === "video" || s.file.type === "audio") s.viewer = createMediaViewer(s);
  else s.viewer = createImageViewer(s);

  applySlotRole(s);
  applyOrder();
  syncPresentationStopButton();

  if (broadcast && canOp) {
    sendPresentMsg("present-add", { ...s.file, view: slotView(s) });
    persistPresent();
  }
}

// Remove a slot's element and let its viewer clean up (timers, observers …).
function destroySlot(s) {
  if (focusedSlotId === s.file.id) setSlotFocused(null);
  s.viewer?.destroy?.();
  s.el.remove();
  slots.delete(s.file.id);
}

// Take one file off the stage. Called by the stop button, by a remote
// "present-remove", and when a presented file is deleted.
async function removeFile(id, { broadcast = true, skipBackend = false } = {}) {
  const s = slots.get(id);
  if (!s) return;

  if (broadcast && canOp && !skipBackend && id === anchorId) {
    await postJSON(`/r/${group}/files/present/stop/`);
    anchorId = null;
  }
  destroySlot(s);
  if (activeId === id) activeId = null;

  if (broadcast && canOp) {
    sendPresentMsg("present-remove", { id });
    persistPresent();
  }
}

// Clear the whole stage (close-room, "present-stop", legacy "present:stop").
function removeAll(broadcast) {
  for (const s of [...slots.values()]) destroySlot(s);
  activeId = null;
  anchorId = null;

  if (canOp) {
    forgetPresent();
    if (broadcast) sendPresentMsg("present-stop", true);
  }
}

// Permissions arrive AFTER the first render ("joined" message), so the slots
// may have been built with the wrong role. When canOp flips, rebuild them all
// with the right role (buttons, pointer events, PDF controls).
function syncPresentationStopButton() {
  const flip = renderedAsOp !== null && renderedAsOp !== canOp;
  renderedAsOp = canOp;

  if (flip) {
    const keepFocused = focusedSlotId;
    const files = [...slots.values()].map((s) => ({ ...s.file, view: slotView(s) }));
    for (const s of [...slots.values()]) destroySlot(s);
    for (const f of files) addFile(f, { broadcast: false, view: f.view });
    if (keepFocused && slots.has(keepFocused)) setSlotFocused(keepFocused);
  } else {
    for (const s of slots.values()) applySlotRole(s);
  }
}

// ---- viewer side (usermessage channel) --------------------------------------

function handlePresentMessage(kind, v) {
  if (canOp) return; // my own stage is authoritative

  if (kind === "present-set") {
    // the operator announced the full list (and its order)
    orderIds = v?.ids || [];
    for (const [id, s] of [...slots]) if (!orderIds.includes(id)) destroySlot(s);
    applyOrder();
  } else if (kind === "present-add" && v?.id != null) {
    const s = slots.get(v.id);
    if (s) {
      // already on screen → just apply the view (scroll position etc.)
      if (v.view) s.viewer?.applySync?.({ id: v.id, ...v.view });
    } else addFile(v, { broadcast: false, view: v.view });
    applyOrder();
  } else if (kind === "present-remove" && v?.id != null) {
    removeFile(v.id, { broadcast: false, skipBackend: true });
  } else if (kind === "present-annot" && v?.id != null) {
    // Operator markup for one PDF page / image; the viewer replaces that
    // surface's stroke list and redraws it.
    slots.get(v.id)?.viewer?.applyAnnot?.(v.key, v.strokes || []);
  } else if (kind === "present-annot-begin" && v?.tid != null) {
    for (const [tid, tr] of annotIncoming)
      if (Date.now() - tr.t > 15000) annotIncoming.delete(tid); // GC abandoned
    annotIncoming.set(v.tid, {
      id: v.id,
      key: v.key,
      n: v.n,
      parts: new Array(v.n),
      t: Date.now(),
    });
  } else if (kind === "present-annot-chunk" && v?.tid != null) {
    const tr = annotIncoming.get(v.tid);
    if (tr && typeof v.i === "number") tr.parts[v.i] = v.s;
  } else if (kind === "present-annot-end" && v?.tid != null) {
    const tr = annotIncoming.get(v.tid);
    annotIncoming.delete(v.tid);
    if (!tr || tr.parts.some((p) => p == null)) return; // incomplete → drop
    try {
      const strokes = JSON.parse(tr.parts.join(""));
      slots.get(tr.id)?.viewer?.applyAnnot?.(tr.key, strokes);
    } catch (err) {
      console.warn("annot reassembly failed:", err);
    }
  } else if (kind === "present-stop") {
    removeAll(false);
  }
}

// One "present-sync" message: apply the view to the matching slot's viewer.
function applyPresentSync(s) {
  if (s) slots.get(s.id)?.viewer?.applySync?.(s);
}

// legacy single-file entry points (chat control channel, section 17)
function renderPresentation(file) {
  if (file) addFile(file, { broadcast: false });
  else removeAll(false);
}

function currentPresentState() {
  const s = [...slots.values()][0];
  const v = s && slotView(s);
  return v ? { id: s.file.id, ...v } : null;
}

// =============================================================================
// 23b. ANNOTATIONS — the operator draws on top of presented PDFs and images
// =============================================================================
//
// Every stroke is stored in NORMALIZED coordinates (0..1 of the page/image
// box), so the marks survive zoom, resize, scroll position and any screen
// size. Surfaces are keyed:
//   • PDF   → the 1-based page number
//   • image → 0
//
// The operator is authoritative. A finished stroke / undo / clear replaces that
// surface's whole stroke list and is sent as one "present-annot" message;
// participants only render what they receive. The maps are also persisted in
// localStorage so an operator refresh does not lose the marks.

// The four swatches shown in the floating annotation pill (matches the design).
const ANNOT_COLORS = ["#ef4444", "#3b82f6", "#22c55e", "#f59e0b"];
const ANNOT_WIDTH = 0.0042; // pen width as a fraction of the surface width
const ANNOT_CHUNK = 1800; // max chars per present-annot chunk (same caution as whiteboard)
const ANNOT_STORE_KEY = `xroom:annots:${group}`;

let annotColor = ANNOT_COLORS[0]; // current pen colour (shared by every slot)
let annotStore = null; // fileId → { [surfaceKey]: stroke[] }
let annotSaveTimer = null;
let annotTransferSeq = 0; // chunked-transfer id generator
const annotIncoming = new Map(); // tid → { id, key, n, parts[], t }

function annotStoreAll() {
  if (!annotStore) {
    try {
      annotStore = JSON.parse(localStorage.getItem(ANNOT_STORE_KEY)) || {};
    } catch {
      annotStore = {};
    }
  }
  return annotStore;
}

// The persisted map for one file (created on first use). Viewers get a plain
// empty object because their marks arrive over the wire.
function annotDataForFile(fileId) {
  const all = annotStoreAll();
  if (!all[fileId] || typeof all[fileId] !== "object") all[fileId] = {};
  return all[fileId];
}

function saveAnnotSoon() {
  clearTimeout(annotSaveTimer);
  annotSaveTimer = setTimeout(() => {
    try {
      localStorage.setItem(ANNOT_STORE_KEY, JSON.stringify(annotStore || {}));
    } catch {}
  }, 300);
}

// Wipe the cached marks (explicit leave / close-room), like forgetPresent().
function forgetAnnots() {
  clearTimeout(annotSaveTimer);
  annotStore = null;
  try {
    localStorage.removeItem(ANNOT_STORE_KEY);
  } catch {}
}

// Normalize a pointer position to a canvas's own box (0..1 on both axes).
function annotPoint(canvas, e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1))),
    y: Math.min(1, Math.max(0, (e.clientY - r.top) / (r.height || 1))),
  };
}

// Paint one surface (a PDF page or an image) from its normalized strokes.
function paintAnnotCanvas(canvas, strokes) {
  if (!canvas) return;
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  if (cw < 2 || ch < 2) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const bw = Math.max(1, Math.round(cw * dpr));
  const bh = Math.max(1, Math.round(ch * dpr));
  if (canvas.width !== bw) canvas.width = bw;
  if (canvas.height !== bh) canvas.height = bh;

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const st of strokes || []) {
    const pts = st.p;
    if (!pts || !pts.length) continue;
    ctx.strokeStyle = st.c || ANNOT_COLORS[0];
    ctx.fillStyle = st.c || ANNOT_COLORS[0];
    ctx.lineWidth = Math.max(1, (st.w || ANNOT_WIDTH) * cw);
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x * cw, pts[0].y * ch, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0].x * cw, pts[0].y * ch);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x * cw, pts[i].y * ch);
    ctx.stroke();
  }
}

// Wire pointer drawing on one overlay canvas. `api` supplies the mode check,
// coordinate mapping, stroke lifecycle and repaint data.
function bindAnnotSurface(canvas, key, api) {
  let drawing = false;
  let raf = 0;

  const repaint = () => {
    raf = 0;
    paintAnnotCanvas(canvas, api.getStrokes(key));
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(repaint);
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (!api.isActive()) return;
    e.preventDefault(); // keep the page/image from being selected or dragged
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    drawing = true;
    api.begin(key, api.point(canvas, e));
    repaint();

    const move = (ev) => {
      if (!drawing) return;
      ev.preventDefault();
      api.extend(key, api.point(canvas, ev));
      schedule();
    };
    const up = (ev) => {
      if (!drawing) return;
      drawing = false;
      try {
        canvas.releasePointerCapture?.(ev.pointerId);
      } catch {}
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", up);
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      repaint();
      api.end(key); // persist + broadcast the finished stroke
    };

    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
  });
}

// The shared pencil + colour swatches + undo + clear cluster. The caller places
// `toggle` and `group` inside its own bar (the PDF pill or the image pill).
function createAnnotControls(api) {
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "pdf-btn annot-toggle";
  toggle.innerHTML = SVG_PENCIL;
  toggle.setAttribute("aria-pressed", "false");
  setTitle(toggle, "قلم حاشیه‌نویسی روی فایل");

  const group = document.createElement("span");
  group.className = "annot-group";

  const swatches = ANNOT_COLORS.map((c) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "annot-color";
    b.style.background = c;
    b.dataset.color = c;
    setTitle(b, "رنگ قلم");
    b.addEventListener("click", () => {
      annotColor = c;
      sync();
    });
    group.appendChild(b);
    return b;
  });

  const sep = document.createElement("span");
  sep.className = "annot-sep";
  group.appendChild(sep);

  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "annot-icon-btn";
  undo.innerHTML = SVG_UNDO;
  setTitle(undo, "واگرد آخرین خط");
  undo.addEventListener("click", () => api.undo());

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "annot-icon-btn annot-clear";
  clear.innerHTML = ICON_DELETE;
  setTitle(clear, "پاک کردن حاشیه‌های این صفحه / تصویر");
  clear.addEventListener("click", () => api.clear());

  const sep2 = document.createElement("span");
  sep2.className = "annot-sep";
  sep2.setAttribute("aria-hidden", "true");

  group.append(undo, sep2, clear);

  function sync() {
    const on = !!api.isActive();
    toggle.classList.toggle("is-active", on);
    toggle.setAttribute("aria-pressed", String(on));
    group.classList.toggle("is-open", on);
    for (const b of swatches) b.classList.toggle("is-selected", b.dataset.color === annotColor);
  }

  toggle.addEventListener("click", () => api.setActive(!api.isActive()));
  sync();

  return { toggle, group, sync };
}

// Send one surface's strokes. Small lists go inline; a heavily annotated page
// is split into begin/chunk/end pieces (JSON string chunks) so no single
// usermessage is oversized. Receivers reassemble in handlePresentMessage.
function sendAnnotPayload(fileId, key, strokes, dest = "") {
  const list = strokes || [];
  let json = "";
  try {
    json = JSON.stringify(list);
  } catch {
    return;
  }
  if (json.length <= ANNOT_CHUNK) {
    sendPresentMsg("present-annot", { id: fileId, key, strokes: list }, dest);
    return;
  }
  const tid = ++annotTransferSeq;
  const n = Math.ceil(json.length / ANNOT_CHUNK);
  sendPresentMsg("present-annot-begin", { id: fileId, key, tid, n }, dest);
  for (let i = 0; i < n; i++) {
    sendPresentMsg(
      "present-annot-chunk",
      { id: fileId, tid, i, s: json.slice(i * ANNOT_CHUNK, (i + 1) * ANNOT_CHUNK) },
      dest,
    );
  }
  sendPresentMsg("present-annot-end", { id: fileId, tid }, dest);
}

// Persist (operator) and broadcast one surface's authoritative stroke list.
function commitSlotAnnot(s, key) {
  if (!canOp) return;
  saveAnnotSoon();
  const strokes = s.viewer?.getAnnot?.(key) || [];
  try {
    sendAnnotPayload(s.file.id, key, strokes);
  } catch (err) {
    // Socket not open (e.g. offline dev): the marks are still saved locally.
    console.warn("annot broadcast failed:", err?.message || err);
  }
}

// Late joiners: replay every annotated surface of one slot to that user.
function sendAllAnnots(s, dest = "") {
  if (!canOp) return;
  const snap = s.viewer?.getAnnotSnapshot?.();
  if (!snap) return;
  for (const [k, strokes] of Object.entries(snap)) {
    if (Array.isArray(strokes) && strokes.length) {
      try {
        sendAnnotPayload(s.file.id, Number(k), strokes, dest);
      } catch {}
    }
  }
}

// ---------- image viewer -----------------------------------------------------
//
// The image keeps its ordinary <img> layout; a same-sized annotation canvas is
// positioned over its rect. A small bottom pill carries the pencil.

function createImageViewer(s) {
  const el = document.createElement("img");
  el.src = s.file.url;
  el.alt = s.file.name || "";
  el.draggable = false;
  s.content.appendChild(el);

  const canvas = document.createElement("canvas");
  canvas.className = "annot-canvas annot-image-canvas";
  s.content.appendChild(canvas);

  const annotData = canOp ? annotDataForFile(s.file.id) : {};
  let annotMode = false;
  let annotControls = null;

  function paint() {
    paintAnnotCanvas(canvas, annotData[0] || []);
  }

  // Match the overlay to the <img> box (the image is flex-centred and scales).
  function positionCanvas() {
    const cr = s.content.getBoundingClientRect();
    const ir = el.getBoundingClientRect();
    if (ir.width < 2 || ir.height < 2) {
      canvas.style.display = "none";
      return;
    }
    canvas.style.display = "block";
    canvas.style.left = `${ir.left - cr.left}px`;
    canvas.style.top = `${ir.top - cr.top}px`;
    canvas.style.width = `${ir.width}px`;
    canvas.style.height = `${ir.height}px`;
    paint();
  }

  const ro = new ResizeObserver(positionCanvas);
  ro.observe(s.content);
  el.addEventListener("load", positionCanvas);
  requestAnimationFrame(positionCanvas);
  const onWinResize = () => positionCanvas();
  window.addEventListener("resize", onWinResize);

  bindAnnotSurface(canvas, 0, {
    isActive: () => annotMode && canOp,
    point: annotPoint,
    getStrokes: () => annotData[0] || [],
    begin(key, pt) {
      (annotData[0] ||= []).push({ c: annotColor, w: ANNOT_WIDTH, p: [pt] });
      paint();
    },
    extend(key, pt) {
      const st = annotData[0]?.[annotData[0].length - 1];
      if (st) {
        st.p.push(pt);
        paint();
      }
    },
    end() {
      paint();
      commitSlotAnnot(s, 0);
    },
  });

  function setAnnotMode(on) {
    if (!canOp) return;
    annotMode = !!on;
    s.content.classList.toggle("annotating", annotMode);
    annotControls?.sync?.();
  }
  function annotUndo() {
    const a = annotData[0];
    if (a?.length) {
      a.pop();
      paint();
      commitSlotAnnot(s, 0);
    }
  }
  function annotClear() {
    if (annotData[0]?.length) {
      annotData[0] = [];
      paint();
      commitSlotAnnot(s, 0);
    }
  }

  if (canOp) {
    const bar = document.createElement("div");
    bar.className = "pdf-controls annot-image-bar";
    annotControls = createAnnotControls({
      isActive: () => annotMode,
      setActive: setAnnotMode,
      undo: annotUndo,
      clear: annotClear,
    });
    bar.append(annotControls.toggle, annotControls.group);
    s.content.appendChild(bar);
  }

  return {
    kind: "image",
    state: () => null,
    applySync() {},
    applyAnnot(key, strokes) {
      annotData[0] = Array.isArray(strokes) ? strokes : [];
      paint();
    },
    getAnnot: () => annotData[0] || [],
    getAnnotSnapshot: () => ({ 0: annotData[0] || [] }),
    setAnnotMode,
    destroy() {
      ro.disconnect();
      window.removeEventListener("resize", onWinResize);
    },
  };
}

// ---------- video / audio viewer --------------------------------------------
//
// The operator's element is the source of truth: play/pause/seek events are
// broadcast (plus a 3 s heartbeat while playing, so late joiners catch up).
// Viewers cannot touch the element; they just follow applySync().
//
// Autoplay policy: a viewer's play() arrives over the socket, outside any user
// gesture, so the browser only permits it while muted. Viewer elements start
// muted and therefore play in sync the instant the operator presses play — no
// "click to play" gate is ever shown. The first interaction anywhere
// (unlockSharedMedia) restores sound. If even muted playback is refused we
// retry muted and wait for that gesture; the picture is never blocked by a
// button the participant has to press before watching.

function createMediaViewer(s) {
  const initial = s.file.view;
  const el = document.createElement(s.file.type); // <video> or <audio>
  el.src = s.file.url;
  el.preload = "auto";
  el.playsInline = true;

  let hb = null; // heartbeat interval (operator)
  let pending = initial || null; // last view received before the element was ready

  const send = () => broadcastSlot(s);

  // Operator's desired transport state, mirrored for unlockSharedMedia()
  // which lives outside this closure ("0" = should be playing).
  el.dataset.wantPaused = initial && initial.paused === false ? "0" : "1";

  // Play while following the operator. With no page gesture yet the element is
  // kept muted (autoplay always allowed); after a gesture we request sound.
  function followPlay() {
    if (canOp) {
      el.play().catch(() => {});
      return;
    }
    el.muted = !mediaGesture;
    const p = el.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => {
        // Unmuted start refused, or a rare muted refusal: force muted and try
        // again so the video still moves; the first gesture restores sound.
        if (!el.muted) el.muted = true;
        el.play().catch(() => {});
      });
    }
  }

  // Make the element follow the operator: jump only when we are further than
  // the tolerance away (2.5 s paused / 1.5 s playing) to avoid constant seeks.
  function applySync(v) {
    pending = v;
    el.dataset.wantPaused = v.paused ? "1" : "0";
    if (el.readyState < 1) return; // loadedmetadata re-applies
    try {
      if (Math.abs(el.currentTime - v.time) > (v.paused ? 0.25 : 1.5))
        el.currentTime = v.time;
    } catch {}
    if (v.paused && !el.paused) el.pause();
    else if (!v.paused && el.paused) followPlay();
  }

  if (canOp) {
    el.controls = true;
    ["play", "pause", "seeked"].forEach((ev) => el.addEventListener(ev, send));
    hb = setInterval(() => !el.paused && send(), 3000);

    if (initial)
      el.addEventListener(
        "loadedmetadata",
        () => {
          el.currentTime = initial.time || 0;
          if (initial.paused === false) el.play().catch(() => {});
        },
        { once: true },
      );
  } else {
    el.controls = false;
    el.disablePictureInPicture = true;
    el.setAttribute("data-sync-viewer", "");
    // Muted until the first page gesture → a network-triggered play() is allowed.
    el.muted = true;
    el.addEventListener("loadedmetadata", () => pending && applySync(pending));
  }

  s.content.appendChild(el);

  return {
    kind: "media",
    state: () => ({ paused: el.paused, time: el.currentTime }),
    applySync,
    destroy() {
      clearInterval(hb);
      try {
        el.pause();
        el.removeAttribute("src");
        el.load(); // stops the download of the media
      } catch {}
    },
  };
}

// ---------- PDF viewer: one engine per shared file ---------------------------
//
// PDF.js renders pages into <canvas>. A 500-page document cannot be drawn at
// once, so:
//   • buildLayout() creates one empty placeholder <div> per page with the
//     right aspect ratio and records each page's top/height in `layout`,
//   • an IntersectionObserver draws a page's canvas only while it is near the
//     viewport and releases it (canvas.width = 0) once it is far away —
//     memory stays flat however long the PDF is,
//   • the current position is expressed as { page, off } (off = 0..1 inside
//     the page) + x (0..1 horizontal scroll) so it is identical on every
//     screen size; the operator's scroll is debounced and broadcast,
//   • zoom is a multiplier on the scroller width; ctrl+wheel also zooms.

function createPdfViewer(s) {
  if (typeof pdfjsLib === "undefined") {
    console.error("PDF.js not loaded");
    notify("PDF.js بارگذاری نشده است");
    return { kind: "pdf", state: () => null, applySync() {}, destroy() {} };
  }

  const initial = s.file.view;
  const p = {
    doc: null, // the pdfjs document
    total: 0,
    sizes: [], // per page: { w, h } at scale 1
    layout: [], // per page: { top, height } in scroll px
    pages: [], // per page: the placeholder <div>
    rendered: new Map(), // page index → { task } currently drawn
    scroller: null,
    inner: null,
    label: null,
    pageInput: null,
    io: null, // IntersectionObserver
    ro: null, // ResizeObserver
    width: 0,
    silent: false, // true while WE are scrolling programmatically
    pos: { page: 1, off: 0 },
    token: 0, // bumped on destroy → stale async work is ignored
    zoom: 1,
    x: 0.5,
    baseW: 0,
    builtZoom: 0,
    zoomLabel: null,
  };

  if (initial?.page) {
    p.pos = { page: initial.page, off: initial.off || 0 };
    p.zoom = clampZoom(initial.zoom || 1);
    p.x = typeof initial.x === "number" ? initial.x : 0.5;
  }

  // ---- annotations: normalized strokes keyed by 1-based page number ----
  const annotData = canOp ? annotDataForFile(s.file.id) : {};
  let annotMode = false; // pencil toggled on by the operator
  let annotLayer = null; // overlay <div> living inside p.inner
  let annotControls = null; // the pencil + colours/undo/clear cluster
  let annotLastKey = null; // last page drawn on → undo/clear target

  // The scroll container. direction:ltr on purpose: in RTL scrollLeft is
  // negative and would break the horizontal position sync.
  const scroller = document.createElement("div");
  scroller.className = canOp
    ? "pdf-scroller pdf-scroller--op"
    : "pdf-scroller pdf-scroller--viewer";
  if (canOp) scroller.tabIndex = 0;

  const inner = document.createElement("div");
  inner.className = "pdf-inner";
  scroller.appendChild(inner);
  s.content.appendChild(scroller);
  p.scroller = scroller;
  p.inner = inner;

  let scrollTimer = null;
  let wheelTimer = null;
  let wheelZoom = 0;

  if (canOp) {
    s.content.appendChild(buildControls()); // the floating toolbar
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("wheel", onWheel, { passive: false });
  }

  // ---- load the document ----
  const token = ++p.token;
  pdfjsLib
    .getDocument({
      url: s.file.url,
      cMapUrl: PDFJS_BASE + "cmaps/", // CJK / Arabic character maps
      cMapPacked: true,
      standardFontDataUrl: PDFJS_BASE + "standard_fonts/",
    })
    .promise.then(async (doc) => {
      // Ask every page for its natural size (fast: no rendering happens).
      const sizes = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) =>
          doc.getPage(i + 1).then((pg) => {
            const v = pg.getViewport({ scale: 1 });
            return { w: v.width, h: v.height };
          }),
        ),
      );
      if (token !== p.token) return doc.destroy(); // destroyed while loading
      p.doc = doc;
      p.total = doc.numPages;
      p.sizes = sizes;
      updateLabel();
      p.ro = new ResizeObserver(() => buildLayout());
      p.ro.observe(scroller);
      buildLayout();
    })
    .catch((err) => {
      if (token !== p.token) return;
      console.error("pdf load:", err);
      notify("خطا در بارگذاری PDF");
    });

  // The current position: the operator reads it from the real scroll position,
  // viewers use the last value they were told.
  function current() {
    return canOp ? { ...getPos(), x: getX() } : { ...p.pos, x: p.x };
  }

  // (Re)create the page placeholders for the current width/zoom.
  function buildLayout() {
    if (!p.doc || !p.scroller) return;
    const base = p.scroller.clientWidth;
    if (!base) return;
    if (base === p.baseW && p.zoom === p.builtZoom && p.pages.length) return; // nothing changed

    const keep = current(); // remember where we are, restore after rebuilding

    p.baseW = base;
    p.builtZoom = p.zoom;
    const W = Math.round(base * p.zoom);
    p.width = W;

    p.io?.disconnect();
    for (const r of p.rendered.values()) r.task?.cancel();
    p.rendered.clear();
    p.inner.replaceChildren();
    p.inner.style.width = `${W}px`; // page width = scroller width × zoom
    p.pages = [];
    p.layout = [];

    const gap = Math.max(4, Math.round(W * 0.01));
    p.inner.style.setProperty("--pdf-gap", `${gap}px`); // space between pages (room.css)

    let top = 0;
    p.sizes.forEach((sz, i) => {
      const height = Math.round((sz.h * W) / sz.w);
      const el = document.createElement("div");
      el.className = "pdf-page";
      el.dataset.index = i;
      el.style.width = `${W}px`;
      el.style.height = `${height}px`;
      p.inner.appendChild(el);
      p.pages.push(el);
      p.layout.push({ top, height });
      top += height + gap;
    });

    // draw pages only when they come near the viewport
    p.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const i = Number(e.target.dataset.index);
          if (e.isIntersecting) drawPageAt(i);
          else releasePage(i);
        }
      },
      { root: p.scroller, rootMargin: "100% 0px" }, // one viewport of look-ahead
    );
    p.pages.forEach((el) => p.io.observe(el));

    setPos(keep, true);
    buildAnnotLayer(); // overlay canvases follow the freshly laid-out pages
  }

  // Draw page `i` into a canvas (high-dpi aware, capped at 16 MP).
  async function drawPageAt(i) {
    if (p.rendered.has(i) || !p.doc) return;
    const tk = p.token;
    const entry = { task: null };
    p.rendered.set(i, entry);
    try {
      const page = await p.doc.getPage(i + 1);
      if (tk !== p.token || p.rendered.get(i) !== entry) return;

      const base = page.getViewport({ scale: 1 });
      const dpr = Math.max(window.devicePixelRatio || 1, 2); // 2× sharpness cap
      let scale = (p.width / base.width) * dpr;
      const px = base.width * base.height * scale * scale;
      if (px > 16e6) scale *= Math.sqrt(16e6 / px); // don't blow up memory

      const vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);

      entry.task = page.render({ canvasContext: canvas.getContext("2d"), viewport: vp });
      await entry.task.promise;
      if (p.rendered.get(i) !== entry) return;
      p.pages[i]?.replaceChildren(canvas);
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") console.warn("pdf render:", err);
      if (p.rendered.get(i) === entry) p.rendered.delete(i);
    }
  }

  // Free the canvas of a page that scrolled far away.
  function releasePage(i) {
    const r = p.rendered.get(i);
    if (!r) return;
    r.task?.cancel();
    p.rendered.delete(i);
    const c = p.pages[i]?.firstChild;
    if (c) c.width = c.height = 0; // this is what really frees the memory
    p.pages[i]?.replaceChildren();
  }

  // ---- annotation overlay ---------------------------------------------------
  // One absolutely-positioned layer inside .pdf-inner mirrors the page boxes;
  // each annotated page (and every page while the pencil is active) gets a
  // same-sized transparent canvas. Keeping the layer outside .pdf-page means
  // PDF.js's own canvas replacement/release never wipes the marks.

  const annotKey = (i) => i + 1; // 0-based layout index → 1-based page number

  function pdfAnnotCanvas(key) {
    return annotLayer?.querySelector(`canvas[data-page="${key}"]`) || null;
  }

  function repaintAnnotKey(key) {
    const c = pdfAnnotCanvas(key);
    if (c) paintAnnotCanvas(c, annotData[key] || []);
  }

  function makePdfAnnotCanvas(i) {
    const key = annotKey(i);
    const L = p.layout[i];
    const c = document.createElement("canvas");
    c.className = "annot-canvas pdf-annot-canvas";
    c.dataset.page = String(key);
    c.style.top = `${L.top}px`;
    c.style.height = `${L.height}px`;
    // Hundreds of blank pages must not each keep the default 300×150 buffer;
    // the first stroke / paint sizes the backing store to the real box.
    c.width = 1;
    c.height = 1;
    bindAnnotSurface(c, key, pdfAnnotApi);
    if (annotData[key]?.length) requestAnimationFrame(() => paintAnnotCanvas(c, annotData[key]));
    return c;
  }

  // (Re)build the whole layer after a layout rebuild or a pencil toggle.
  function buildAnnotLayer() {
    if (!p.inner || !p.layout.length) return;
    // A pencil toggle calls this without buildLayout()'s replaceChildren(), so
    // detach any previous layer first — otherwise toggling stacks overlays.
    annotLayer?.remove();
    annotLayer = null;
    const layer = document.createElement("div");
    layer.className = "pdf-annot-layer";
    for (let i = 0; i < p.layout.length; i++) {
      const key = annotKey(i);
      if (annotMode || annotData[key]?.length) layer.appendChild(makePdfAnnotCanvas(i));
    }
    p.inner.appendChild(layer);
    annotLayer = layer;
  }

  const pdfAnnotApi = {
    isActive: () => annotMode && canOp,
    point: annotPoint,
    getStrokes: (key) => annotData[key] || [],
    begin(key, pt) {
      annotLastKey = key;
      (annotData[key] ||= []).push({ c: annotColor, w: ANNOT_WIDTH, p: [pt] });
      repaintAnnotKey(key);
    },
    extend(key, pt) {
      const st = annotData[key]?.[annotData[key].length - 1];
      if (st) {
        st.p.push(pt);
        repaintAnnotKey(key);
      }
    },
    end(key) {
      repaintAnnotKey(key);
      commitSlotAnnot(s, key);
    },
  };

  function setAnnotMode(on) {
    if (!canOp) return;
    annotMode = !!on;
    s.content.classList.toggle("annotating", annotMode);
    if (p.layout.length) buildAnnotLayer(); // add/remove drawable page canvases
    annotControls?.sync?.();
  }

  // Undo/clear target the page the operator last drew on (falls back to the
  // page currently shown by the navigator).
  function annotCurrentKey() {
    return annotLastKey || p.pos.page || 1;
  }

  function annotUndo() {
    const key = annotCurrentKey();
    const arr = annotData[key];
    if (!arr?.length) return;
    arr.pop();
    repaintAnnotKey(key);
    commitSlotAnnot(s, key);
  }

  function annotClear() {
    const key = annotCurrentKey();
    if (!annotData[key]?.length) return;
    annotData[key] = [];
    repaintAnnotKey(key);
    commitSlotAnnot(s, key);
  }

  // Incoming "present-annot" (viewers only): replace one page's strokes.
  function applyAnnot(key, strokes) {
    key = Number(key);
    annotData[key] = Array.isArray(strokes) ? strokes : [];
    if (!annotLayer) return; // buildAnnotLayer() paints it once layout is ready
    let c = pdfAnnotCanvas(key);
    if (!c && annotData[key].length) {
      const i = key - 1;
      if (i >= 0 && i < p.layout.length) {
        c = makePdfAnnotCanvas(i);
        annotLayer.appendChild(c);
      }
    }
    if (c) paintAnnotCanvas(c, annotData[key]);
  }

  const getAnnot = (key) => annotData[key] || [];
  const getAnnotSnapshot = () => ({ ...annotData });

  // Scroll position → { page, off }: binary search over the page tops.
  function getPos() {
    const sc = p.scroller;
    if (!sc || !p.layout.length) return p.pos;
    const y = sc.scrollTop;
    let lo = 0,
      hi = p.layout.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p.layout[mid].top <= y) lo = mid;
      else hi = mid - 1;
    }
    const { top, height } = p.layout[lo];
    return { page: lo + 1, off: Math.min(1, Math.max(0, (y - top) / height)) };
  }

  // Horizontal scroll as a 0..1 fraction (0 = left edge, 1 = right edge).
  function getX() {
    const sc = p.scroller;
    const max = sc ? sc.scrollWidth - sc.clientWidth : 0;
    return max > 1 ? sc.scrollLeft / max : p.x;
  }

  // Move to a position. `silent` = this is a remote sync, so do NOT broadcast
  // it back (guarded by p.silent for the following animation frame).
  function setPos(pos, silent = false) {
    if (!pos) return;
    p.pos = {
      page: Math.max(1, Math.floor(pos.page) || 1),
      off: Math.min(1, Math.max(0, pos.off || 0)),
    };
    if (typeof pos.x === "number") p.x = Math.min(1, Math.max(0, pos.x));

    const sc = p.scroller;
    if (!sc || !p.layout.length) return; // remembered; applied when the layout is built
    const i = Math.min(p.pos.page, p.layout.length) - 1;
    const { top, height } = p.layout[i];

    if (silent) {
      p.silent = true;
      requestAnimationFrame(() => (p.silent = false));
    }
    sc.scrollTop = top + p.pos.off * height;
    const maxX = sc.scrollWidth - sc.clientWidth;
    sc.scrollLeft = maxX > 0 ? p.x * maxX : 0;
    updateLabel();
  }

  function goTo(n) {
    if (!p.layout.length) return;
    setPos({ page: Math.min(Math.max(1, n), p.total), off: 0, x: getX() });
  }

  function setZoom(z, broadcast) {
    z = clampZoom(z);
    if (z === p.zoom) return;
    p.zoom = z;
    updateLabel();
    buildLayout();
    if (broadcast) broadcastSlot(s);
  }

  // The operator scrolled → remember, refresh the label, broadcast (debounced).
  function onScroll() {
    if (p.silent) return; // this scroll came from setPos(), not from the user
    p.pos = getPos();
    p.x = getX();
    updateLabel();
    if (scrollTimer) return;
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      broadcastSlot(s);
    }, 80);
  }

  // Ctrl + wheel = zoom (debounced; 1.1× per notch).
  function onWheel(e) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    wheelZoom = (wheelZoom || p.zoom) * (e.deltaY < 0 ? 1.1 : 1 / 1.1);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      setZoom(wheelZoom, true);
      wheelZoom = 0;
    }, 80);
  }

  function updateLabel() {
    if (p.label) p.label.textContent = "/ " + (p.total || "…");
    if (p.pageInput) {
      p.pageInput.disabled = !p.total;
      p.pageInput.style.opacity = p.total ? "1" : ".45";
      p.pageInput.style.width = `${Math.max(2, String(p.total || 1).length) + 0.5}ch`;
      p.pageInput.setAttribute("aria-valuemax", String(p.total || 1));
      p.pageInput.setAttribute("aria-valuenow", String(p.pos.page || 1));
      if (document.activeElement !== p.pageInput) p.pageInput.value = String(p.pos.page || 1);
    }
    if (p.zoomLabel) p.zoomLabel.textContent = `${Math.round(p.zoom * 100)}%`;
  }

  // The floating toolbar (LTR pill):
  // [pencil] | [‹] [ page / total ] [›] | [−] 100% [+]
  // The colour/undo/clear cluster floats above the bar as its own pill.
  function buildControls() {
    const bar = document.createElement("div");
    bar.className = "pdf-controls";

    const mk = (text, label, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pdf-btn";
      b.textContent = text;
      setTitle(b, label);
      b.addEventListener("click", fn);
      return b;
    };

    // Square icon button (chevrons / zoom) with an optional modifier class.
    const iconBtn = (svg, label, fn, extra = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `pdf-icon-btn ${extra}`.trim();
      b.innerHTML = svg;
      setTitle(b, label);
      b.addEventListener("click", fn);
      return b;
    };

    const divider = () => {
      const d = document.createElement("span");
      d.className = "pdf-sep";
      d.setAttribute("aria-hidden", "true");
      return d;
    };

    // reads left-to-right as [current page] / total → "1 / 518"
    const pageBox = document.createElement("span");
    pageBox.className = "pdf-pagebox";
    pageBox.dir = "ltr";

    const input = document.createElement("input");
    input.type = "text";
    input.inputMode = "numeric";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.dir = "ltr";
    input.disabled = !p.total;
    input.value = String(p.pos.page || 1);
    input.className = "pdf-page-input";
    input.title = "شماره صفحه — Enter برای رفتن (میان‌بر: G)";
    input.setAttribute("aria-label", "شماره صفحه");
    input.setAttribute("role", "spinbutton");
    input.setAttribute("aria-valuemin", "1");
    input.setAttribute("enterkeyhint", "go");
    p.pageInput = input;

    p.label = document.createElement("span");
    p.label.className = "pdf-page-total";
    p.label.dir = "ltr";

    pageBox.append(input, p.label);

    // -- feedback while typing: red flash + shake = invalid, azure = clamped,
    //    green = accepted. The colours are transient so they stay inline. --
    let flashTimer = null;
    const flash = (color) => {
      clearTimeout(flashTimer);
      input.style.borderColor = color;
      flashTimer = setTimeout(() => {
        flashTimer = null;
        input.style.borderColor = ""; // back to the CSS default (focus ring etc.)
      }, 450);
    };
    const shake = () =>
      input.animate?.(
        [
          { transform: "translateX(0)" },
          { transform: "translateX(-3px)" },
          { transform: "translateX(3px)" },
          { transform: "translateX(-2px)" },
          { transform: "translateX(0)" },
        ],
        { duration: 220, easing: "ease-in-out" },
      );
    const syncInput = () => (input.value = String(p.pos.page || 1));

    const jump = (page) => {
      if (p.layout.length) goTo(page);
      else {
        setPos({ page, off: 0, x: p.x });
        updateLabel();
      }
      input.value = String(page);
    };

    const commit = () => {
      if (!p.total) return syncInput();
      // accept Persian digits too: "۱۲" → "12"
      const raw = latinDigits(input.value).replace(/\D/g, "");
      const n = parseInt(raw, 10);
      if (!raw || isNaN(n)) {
        syncInput();
        shake();
        flash("#f87171");
        return;
      }
      const page = Math.min(Math.max(1, n), p.total); // clamp into range
      if (page !== n) {
        shake();
        flash("#fbbf24");
      } else flash("#34d399");
      jump(page);
    };

    const step = (d) => {
      const raw = latinDigits(input.value).replace(/\D/g, "");
      const cur = parseInt(raw, 10) || p.pos.page || 1;
      input.value = String(cur + d);
      commit();
    };

    let skipBlurCommit = false;
    input.addEventListener("input", () => {
      const clean = latinDigits(input.value).replace(/\D/g, "");
      if (clean !== input.value) input.value = clean;
    });
    input.addEventListener("focus", () => {
      input.select();
    });
    input.addEventListener("mouseup", (e) => e.preventDefault()); // keep the selection
    input.addEventListener("blur", () => {
      if (skipBlurCommit) {
        skipBlurCommit = false;
        syncInput();
      } else commit();
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // don't trigger the global presentation shortcuts
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
        skipBlurCommit = true;
        input.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        skipBlurCommit = true;
        input.blur();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        step(1);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        step(-1);
      }
    });

    p.zoomLabel = mk("100%", "اندازه واقعی — بازنشانی بزرگ‌نمایی", () => setZoom(1, true));
    p.zoomLabel.classList.add("pdf-zoom-label");

    // Pencil + colours/undo/clear. The pencil lives in this bottom bar; the
    // colour cluster floats above the bar as a separate pill (.annot-group).
    annotControls = createAnnotControls({
      isActive: () => annotMode,
      setActive: setAnnotMode,
      undo: annotUndo,
      clear: annotClear,
    });

    // In the LTR pill: left chevron = previous page, right chevron = next page.
    const prevBtn = iconBtn(
      SVG_CHEVRON_LEFT,
      "صفحه قبل",
      () => {
        const q = getPos();
        goTo(q.off > 0.05 ? q.page : q.page - 1);
      },
      "pdf-nav-btn",
    );
    const nextBtn = iconBtn(
      SVG_CHEVRON_RIGHT,
      "صفحه بعد",
      () => goTo(getPos().page + 1),
      "pdf-nav-btn",
    );
    const zoomOutBtn = iconBtn(SVG_MINUS, "کوچک‌نمایی", () => setZoom(p.zoom / ZOOM_STEP, true), "pdf-zoom-btn");
    const zoomInBtn = iconBtn(SVG_PLUS, "بزرگ‌نمایی", () => setZoom(p.zoom * ZOOM_STEP, true), "pdf-zoom-btn");

    bar.append(
      annotControls.toggle,
      divider(),
      prevBtn,
      pageBox,
      nextBtn,
      divider(),
      zoomOutBtn,
      p.zoomLabel,
      zoomInBtn,
      annotControls.group,
    );

    updateLabel();
    return bar;
  }

  // What this viewer reports upward (the "view": sent with every sync message).
  function state() {
    if (!p.layout.length) return { ...p.pos, zoom: p.zoom, x: p.x };
    return { ...getPos(), zoom: p.zoom, x: getX() };
  }

  // Follow the operator: zoom rebuilds the layout, page/off/x scrolls.
  function applySync(v) {
    if (!v) return;
    if (typeof v.zoom === "number" && clampZoom(v.zoom) !== p.zoom) {
      p.zoom = clampZoom(v.zoom);
      buildLayout();
    }
    if (v.page) setPos({ page: v.page, off: v.off, x: v.x }, true);
    updateLabel();
  }

  function destroy() {
    p.token++; // invalidate every pending async callback
    p.ro?.disconnect();
    p.io?.disconnect();
    clearTimeout(scrollTimer);
    clearTimeout(wheelTimer);
    for (const r of p.rendered.values()) r.task?.cancel();
    p.rendered.clear();
    p.doc?.destroy?.();
    p.doc = null;
  }

  return {
    kind: "pdf",
    state,
    applySync,
    destroy,
    stepPage: (d) => goTo(p.pos.page + d),
    zoomBy: (f) => setZoom(p.zoom * f, true),
    setZoom,
    focusInput: () => p.pageInput?.focus(),
    // annotations
    applyAnnot,
    getAnnot,
    getAnnotSnapshot,
    setAnnotMode,
  };
}

// Operator keyboard shortcuts for the PDF I touched last (or the first PDF on
// screen):  ← → page, + − zoom, 0 reset, G focus the go-to-page box.
// (removeEventListener + addEventListener = idempotent registration.)
document.removeEventListener("keydown", onPresentKeydown);
document.addEventListener("keydown", onPresentKeydown);

function onPresentKeydown(e) {
  if (e.defaultPrevented) return; // a duplicate listener already handled this press
  if (!canOp || !slots.size) return;
  if (e.target.closest?.("input, textarea, select")) return; // typing somewhere
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  let s = activeId ? slots.get(activeId) : null;
  if (!s || s.viewer?.kind !== "pdf")
    s = [...slots.values()].find((x) => x.viewer?.kind === "pdf");
  if (!s) return;

  if (e.code === "KeyG") {
    e.preventDefault();
    s.viewer.focusInput?.();
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    s.viewer.stepPage?.(1);
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    s.viewer.stepPage?.(-1);
  } else if (e.key === "+" || e.key === "=") {
    e.preventDefault();
    s.viewer.zoomBy?.(ZOOM_STEP);
  } else if (e.key === "-") {
    e.preventDefault();
    s.viewer.zoomBy?.(1 / ZOOM_STEP);
  } else if (e.key === "0") {
    e.preventDefault();
    s.viewer.setZoom?.(1, true);
  }
}

// ---- Restore on load (late joiners / refresh) ------------------------------
// Priority:
//   1. the operator's own saved set (localStorage) — survives an op refresh,
//   2. the single file the backend remembers (rendered into the page),
//   3. …otherwise an empty stage; late joiners get the set via announceSlots.

const currentPresentationEl = document.getElementById("current-presentation");
const initialPresentation = currentPresentationEl
  ? JSON.parse(currentPresentationEl.textContent)
  : null;
const savedPresent = readPresent();

if (savedPresent?.files?.length) {
  for (const f of savedPresent.files) addFile(f, { broadcast: false, view: f.view });
  anchorId = savedPresent.anchorId ?? savedPresent.files[savedPresent.files.length - 1].id;
} else if (initialPresentation) {
  addFile(initialPresentation, { broadcast: false });
  anchorId = initialPresentation.id;
}

// ---- Start / stop (operator, legacy chat signalling) ------------------------
//
// This is the pair wired to the files list ("ارائه به همه") and the chat
// control channel ("present:…"). It still broadcasts over chat so clients that
// only listen to the CTRL channel stay in sync; the richer present-* messages
// keep late joiners and view-sync working.

async function startPresentation(file) {
  const data = await postJSON(`/r/${group}/files/${file.id}/present/`);
  if (!data) return notify("خطا در ارائه فایل");

  renderPresentation(data);

  const encoded = encodeURIComponent(
    JSON.stringify({ id: data.id, name: data.name, url: data.url, type: data.type }),
  );
  sc.chat("", "", `${CTRL}present:${encoded}`);
}

async function stopPresentation() {
  const data = await postJSON(`/r/${group}/files/present/stop/`);
  if (!data) return notify("خطا در توقف ارائه");

  renderPresentation(null);
  sc.chat("", "", `${CTRL}present:stop`);
}

// =============================================================================
// 24. USERS SECTION MENU — lower hands, hide users, export CSV
// =============================================================================
//
// The three-dot button in the users titlebar (injected below, operators only
// via body.can-op) opens this menu:
//   • پایین آوردن همه دست‌ها          — clears every raised hand (everyone)
//   • عدم نمایش کاربران به یکدیگر     — "hide users" mode: participants then see
//                                        only themselves + operators
//   • دریافت خروجی از کاربران حاضر     — download the users list as CSV

const usersMenu = createPopupMenu("users-menu");

function openUsersMenuFor(btn) {
  usersMenu.open(btn, (menu) => {
    // all hands down — visible to everyone
    menu.appendChild(
      createMenuItem("پایین آوردن همه دست‌ها", {
        icon: SVG_HAND,
        onClick: (e) => {
          e.stopPropagation();
          sc.chat("", "", `${CTRL}hand-down-all`);
          handStates.clear();
          renderUsers();
          usersMenu.close();
        },
      }),
    );

    // hide users + export — operator only
    if (canOp) {
      menu.appendChild(
        createCheckboxMenuItem(
          "عدم نمایش کاربران به یکدیگر",
          hideUsers,
          (checked) => {
            toggleHideUsers(checked);
          },
          SVG_USERS,
        ),
      );

      menu.appendChild(
        createMenuItem("دریافت خروجی از کاربران حاضر", {
          icon: ICON_DOWNLOAD,
          onClick: (e) => {
            e.stopPropagation();
            usersMenu.close();
            exportUsersCSV();
          },
        }),
      );
    }
  });
}

// "Hide users" toggle: server first, then local UI, then broadcast.
async function toggleHideUsers(hidden) {
  usersMenu.close();

  const data = await postJSON(`/r/${group}/users/hide/`, { hidden });
  if (!data) return notify("خطا در تغییر وضعیت نمایش کاربران");

  hideUsers = !!data.hidden;
  renderUsers();
  sc.chat("", "", `${CTRL}hideusers:${hideUsers ? 1 : 0}`);
  notify(hideUsers ? "کاربران به یکدیگر نمایش داده نمی‌شوند" : "نمایش کاربران برای همه فعال شد");
}

// The button itself is created here and moved into the users titlebar next to
// the existing collapse chevron (same wrapper the chat titlebar uses).
const usersMenuBtn = document.createElement("button");
usersMenuBtn.type = "button";
usersMenuBtn.className = "users-menu-btn"; // NOT .user-menu-btn — that's the per-row one
usersMenuBtn.setAttribute("aria-haspopup", "menu");
usersMenuBtn.setAttribute("aria-expanded", "false");
setTitle(usersMenuBtn, "گزینه‌های کاربران");
usersMenuBtn.innerHTML = SVG_MENU;
usersMenuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  openUsersMenuFor(usersMenuBtn);
});

const usersTitle = document.querySelector(".room-users-title");
if (usersTitle) {
  // same wrapper the chat header uses: title on one side, buttons grouped on the other
  const actions = document.createElement("div");
  actions.className = "chat-titlebar-actions";
  const toggle = usersTitle.querySelector(".collapse-toggle");
  if (toggle) actions.appendChild(toggle); // move the existing chevron into the group
  actions.appendChild(usersMenuBtn); // 3 dots next to it
  usersTitle.appendChild(actions);
}

// =============================================================================
// 25. OPERATOR ROOM TIMER
// =============================================================================
//
// A small "how long has the teacher been in the room" clock next to the room
// name. How it stays the same for everybody:
//   • the operator's copy is the source of truth (opTimer.start = epoch ms),
//   • it is cached in localStorage (so a refresh resumes instantly) and on the
//     server (GET/POST /r/<group>/timer/),
//   • the operator broadcasts it with CTRL optimer:<ts> (and optimer:stop);
//     late joiners get it in sc.onuser (section 04),
//   • every client just renders (now − start) once per second — no ticking
//     messages needed, the clocks are close enough.

const OP_TIMER_KEY = `xroom:optimer:${group}`;
const OP_TIMER_MAX_AGE = 24 * 60 * 60 * 1000; // cached start older than 24 h → ignore

let opTimer = { el: null, timer: null, start: 0 };
let roomTimerSynced = false;

// Ask the server for the timer value. Operators POST their value (sync on
// load); participants GET it. Also broadcasts, so anyone already in step 0
// receives the value too.
async function syncRoomTimer() {
  try {
    const res = await fetch(`/r/${group}/timer/`, {
      method: canOp ? "POST" : "GET",
      headers: csrf() ? { "X-CSRFToken": csrf() } : {},
      credentials: "same-origin",
    });
    if (!res.ok) return;
    const { start } = await res.json();
    if (start) {
      saveOpTimerStart(start); // cache only
      roomTimerSynced = true;
      updateOpTimerStart(start);
      if (canOp) broadcastOpTimer(); // tell anyone already seated
    }
  } catch {}
}

function readOpTimerStart() {
  try {
    const v = JSON.parse(localStorage.getItem(OP_TIMER_KEY) || "null");
    if (typeof v === "number" && v > 0 && Date.now() - v < OP_TIMER_MAX_AGE) return v;
  } catch {}
  return null;
}

function saveOpTimerStart(ts) {
  try {
    localStorage.setItem(OP_TIMER_KEY, JSON.stringify(ts));
  } catch {}
}

function clearOpTimerStart() {
  try {
    localStorage.removeItem(OP_TIMER_KEY);
  } catch {}
}

// Create the element (first time) and start its 1-second tick.
function renderOpTimer(start) {
  if (opTimer.el) return;

  const el = document.createElement("span");
  el.className = "op-timer";
  el.title = "زمان حضور مدیر در اتاق";
  el.setAttribute("data-norec", ""); // mark: not part of the recorded content
  el.textContent = "۰۰:۰۰";
  (document.querySelector(".room-info") || document.body).prepend(el);
  opTimer = { el, start, timer: null };

  const pad = (n) => String(n).padStart(2, "0");
  const tick = () => {
    if (!opTimer.el) return;
    const sec = Math.max(0, Math.floor((Date.now() - opTimer.start) / 1000));
    const hh = Math.floor(sec / 3600),
      mm = Math.floor((sec % 3600) / 60),
      ss = sec % 60;
    opTimer.el.textContent = faDigits(
      hh > 0 ? `${pad(hh)}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`,
    );
  };
  tick();
  opTimer.timer = setInterval(tick, 1000);
}

// A new start value arrived (from the server or the CTRL channel).
function updateOpTimerStart(start) {
  if (!Number.isFinite(start) || start <= 0) return;
  if (opTimer.el) {
    opTimer.start = start;
    return;
  } // live tick picks it up next beat
  renderOpTimer(start);
}

// Called when we join: show the cached value immediately, then ask the server.
function startOpTimer() {
  const cached = readOpTimerStart();
  if (cached && !opTimer.el) renderOpTimer(cached);
  syncRoomTimer();
}

function stopOpTimer() {
  clearInterval(opTimer.timer);
  opTimer.el?.remove();
  opTimer = { el: null, timer: null, start: 0 };
}

function broadcastOpTimer() {
  if (!canOp || !joined || !opTimer.start) return;
  sc.chat("", "", `${CTRL}optimer:${opTimer.start}`);
}

function broadcastOpTimerStop() {
  if (!joined) return;
  sc.chat("", "", `${CTRL}optimer:stop`);
}

// =============================================================================
// 26. PROMOTED CAMS — the operator moves a camera into the share area
// =============================================================================
//
// Every camera normally sits in the small .room-cams grid. When the operator
// clicks the ⤢ button on a tile, that stream id is added to `promotedCams`
// and the tile is MOVED into a .promoted-cams grid inside the share area —
// big, next to the presentation. The same click again demotes it.
// The set is broadcast with CTRL campromote:<sid> / camdemote:<sid>.

const promotedCams = new Set(); // stream ids currently shown in the shared area
let promotedCamsEl = null;

// The big grid container is created on first use (a room that never promotes
// a camera never creates it).
function ensurePromotedCamsEl() {
  if (promotedCamsEl && promotedCamsEl.isConnected) return promotedCamsEl;
  promotedCamsEl = document.createElement("div");
  promotedCamsEl.className = "promoted-cams";
  promotedCamsEl.hidden = true;
  shareArea.appendChild(promotedCamsEl);
  return promotedCamsEl;
}

// Fit the grid to its contents: as square as possible. The numbers travel to
// CSS as custom properties (room.css → .promoted-cams reads --pc-cols/--pc-rows).
function updatePromotedCamsLayout() {
  if (!promotedCamsEl) return;

  const count = promotedCamsEl.querySelectorAll(":scope > .cam-tile").length;
  if (count === 0) {
    promotedCamsEl.hidden = true;
    promotedCamsEl.style.removeProperty("--pc-cols");
    promotedCamsEl.style.removeProperty("--pc-rows");
    return;
  }

  promotedCamsEl.hidden = false;
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  promotedCamsEl.style.setProperty("--pc-cols", cols);
  promotedCamsEl.style.setProperty("--pc-rows", rows);
}

// One camera tile: the <video> + the promote/demote button on the corner.
function createCamTile(streamId, videoEl) {
  const tile = document.createElement("div");
  tile.id = "t-" + streamId; // "the tile of this stream"
  tile.className = "cam-tile";
  tile.dataset.streamId = streamId;
  tile.appendChild(videoEl);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cam-promote-btn";
  setTitle(btn, "نمایش در صفحه اشتراک‌گذاری");
  btn.innerHTML =
    `<span class="icon-promote">${SVG_EXPAND}</span>` +
    `<span class="icon-demote">${SVG_COLLAPSE}</span>`;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!canOp) return; // button is hidden for non-ops anyway
    if (promotedCams.has(streamId)) demoteCam(streamId);
    else promoteCam(streamId);
  });
  tile.appendChild(btn);
  return tile;
}

// Move a tile to wherever it currently belongs (grid or shared area).
function rearrangeCamTile(streamId) {
  const tile = document.getElementById("t-" + streamId);
  if (!tile) return;

  const isPromoted = promotedCams.has(streamId);
  const target = isPromoted ? ensurePromotedCamsEl() : camsArea;
  target.appendChild(tile); // appendChild MOVES the existing element

  const btn = tile.querySelector(".cam-promote-btn");
  if (btn) {
    btn.classList.toggle("is-promoted", isPromoted);
    setTitle(btn, isPromoted ? "خروج از صفحه اشتراک‌گذاری" : "نمایش در صفحه اشتراک‌گذاری");
  }
  syncCams();
  updatePromotedCamsLayout();
}

function promoteCam(streamId, { broadcast = true } = {}) {
  if (promotedCams.has(streamId)) return;
  promotedCams.add(streamId);
  rearrangeCamTile(streamId);
  if (broadcast && canOp) sc.chat("", "", `${CTRL}campromote:${streamId}`);
}

function demoteCam(streamId, { broadcast = true } = {}) {
  if (!promotedCams.has(streamId)) return;
  promotedCams.delete(streamId);
  rearrangeCamTile(streamId);
  if (broadcast && canOp) sc.chat("", "", `${CTRL}camdemote:${streamId}`);
}

// =============================================================================
// 27. WHITEBOARD — the shared drawing surface
// =============================================================================
//
// The board is a Quickdraw canvas inside #whiteboard-container. The operator
// owns it; viewers follow a snapshot stream.
//
// ── Layout trick (important!) ────────────────────────────────────────────────
// Quickdraw maps the pointer with getBoundingClientRect() (which INCLUDES a
// css transform: scale()) but draws in clientWidth units (which ignores it).
// So the board is NEVER css-scaled: a plain white "page" is sized to the
// largest rectangle of the board's aspect that fits the slot (layoutPage()),
// and Quickdraw's own camera zooms the drawing to fit that page (fitCamera()).
// The camera is locked so wheel/pinch cannot move it: everybody sees exactly
// the whole board.
//
// ── Sizes ────────────────────────────────────────────────────────────────────
// The board has a "logical size" in page units (identical for everyone). The
// operator's board takes the shape of its slot (1600 wide, height follows the
// slot); when the drawing would no longer fit, the board GROWS (same shape)
// instead of cropping. The logical size travels with every snapshot.
//
// ── Transport (usermessage channel) ──────────────────────────────────────────
//   whiteboard-show      { size, snap }          make it visible + snapshot
//   whiteboard-snapshot  { size, snap }          normal update
//   whiteboard-hide                              hide it
//   whiteboard-begin/chunk/end                   big snapshots split in ≤1800-char
//                                                pieces (JSON string chunks)
//   whiteboard-hide / whiteboard-show
//
// ── Persistence ──────────────────────────────────────────────────────────────
// The operator's board (owner flag, size, snapshot) is saved to localStorage
// (`xroom:wb:<group>`) with a 400 ms debounce and restored after a refresh.

const WB_STORE_KEY = `xroom:wb:${group}`; // localStorage key
const WB_CHUNK = 1800; // max characters per usermessage chunk
const WB_DEFAULT_SIZE = { w: 1280, h: 720 }; // 16:9 until the operator's slot decides

let wbForgotten = false; // after whiteboardForget(): stop persisting forever
let wbBoard = null; // the Quickdraw instance
let wbIsOwner = false; // may I draw? (the operator does, viewers only look)
let wbOwnerId = null; // viewer: user id of the owner (to hide when they leave)
let wbRestored = false; // restore attempt done?
let wbSaveTimer = null; // debounce timer for persisting
let wbSendTimer = null; // throttle timer for broadcasting snapshots
let wbGrowTimer = null; // debounce timer for "board grew" re-broadcast
let wbTransferSeq = 0; // id generator for chunked transfers
const wbIncoming = new Map(); // transferId → { n, parts[], show, size, from, t }

let wbPage = null; // the fitted white sheet Quickdraw lives in (NEVER css-scaled)
let wbLogicalSize = null; // board size in page units; the same for everyone
let wbBoxObserver = null;
let wbFocused = false; // LOCAL view state: board fills the whole stage, other slots hidden
let wbFsBtn = null; // the in-board fullscreen/focus toggle (available to every user)

const wbBox = () => document.getElementById("whiteboard-container");
// noecho=true: the server does not echo this usermessage back to us.
const wbSend = (kind, dest, value) => sc.userMessage(kind, dest, value, true);

function wbContainerSize() {
  const b = wbBox();
  return { w: Math.max(1, b.clientWidth), h: Math.max(1, b.clientHeight) };
}

// Create (once) the white page element inside the container.
// The container itself is styled in room.css (#whiteboard-container); the
// page gets its position/size from layoutPage() below.
function wbEnsurePage() {
  if (wbPage && wbPage.isConnected) return wbPage;
  const b = wbBox();
  wbPage = document.createElement("div");
  wbPage.className = "wb-page"; // room.css: absolute, left/top 0, background #fff
  b.appendChild(wbPage);
  wbLayoutPage();
  return wbPage;
}

// The largest rectangle of the board's aspect that fits the slot the room
// gave us, centred. (No css scale involved — see the layout trick above.)
function wbLayoutPage() {
  if (!wbPage) return;
  const b = wbBox();
  const cw = b.clientWidth,
    ch = b.clientHeight;
  if (cw < 2 || ch < 2) return;

  const P = wbLogicalSize || WB_DEFAULT_SIZE;
  const k = Math.min(cw / P.w, ch / P.h);
  const fw = Math.max(1, Math.floor(P.w * k));
  const fh = Math.max(1, Math.floor(P.h * k));

  const st = wbPage.style;
  const l = Math.floor((cw - fw) / 2) + "px",
    t = Math.floor((ch - fh) / 2) + "px";
  if (st.left !== l) st.left = l;
  if (st.top !== t) st.top = t;
  if (st.width !== fw + "px") st.width = fw + "px";
  if (st.height !== fh + "px") st.height = fh + "px";

  wbFitCamera();
}

// Point Quickdraw's internal camera at exactly the whole board: nothing cut,
// the same picture for everybody. (It re-renders via _afterCamera; the camera
// event that emits lands back here and is a no-op because nothing changed.)
function wbFitCamera() {
  const ed = wbBoard?.editor;
  if (!ed || !wbPage) return;
  const cw = wbPage.clientWidth,
    ch = wbPage.clientHeight;
  if (cw < 2 || ch < 2) return;

  const P = wbLogicalSize || WB_DEFAULT_SIZE;
  const z = Math.min(cw / P.w, ch / P.h);
  const cam = { x: (cw / z - P.w) / 2, y: (ch / z - P.h) / 2, z };
  const c = ed.camera;
  if (Math.abs(c.x - cam.x) < 1e-4 && Math.abs(c.y - cam.y) < 1e-4 && Math.abs(c.z - cam.z) < 1e-6)
    return;

  ed.camera = cam;
  ed._afterCamera?.(); // re-render; emits "camera" which lands back here as a no-op
}

// Nobody may move the camera: wheel / pinch / hand tool are disabled.
function wbLockCamera() {
  const ed = wbBoard.editor;
  ed.setCamera = () => {};
  ed.on("camera", wbFitCamera); // anything that writes the camera directly (e.g. "fit")
}

// Change the logical board size (the same number is used by every client).
// Returns true when it actually changed.
function wbSetLogicalSize(size) {
  if (!size || !(size.w > 0 && size.h > 0)) return false;
  const w = Math.round(size.w),
    h = Math.round(size.h);
  if (wbLogicalSize && wbLogicalSize.w === w && wbLogicalSize.h === h) return false;
  wbLogicalSize = { w, h };
  wbLayoutPage();
  return true;
}

// OPERATOR: the board always has the exact shape of the slot the room gives
// it, so it fills that slot edge to edge. Width stays 1600 units and the
// height follows the slot, so everything already drawn keeps its coordinates.
// If the drawing would no longer fit, the board grows (same shape) rather
// than cutting it off.
function wbOwnerFit() {
  if (!wbIsOwner || !wbBoard || wbBox().classList.contains("hidden")) return;

  const c = wbContainerSize();
  if (c.w < 50 || c.h < 50) return;

  let w = WB_DEFAULT_SIZE.w;
  let h = Math.round((w * c.h) / c.w);

  // does everything already drawn still fit? if not, grow both dimensions
  const cb = wbBoard.editor.contentBounds?.();
  if (cb) {
    const f = Math.max(1, (cb.x + cb.w + 20) / w, (cb.y + cb.h + 20) / h);
    w = Math.round(w * f);
    h = Math.round(h * f);
  }

  if (wbSetLogicalSize({ w, h })) {
    clearTimeout(wbGrowTimer);
    wbGrowTimer = setTimeout(() => wbBroadcastSnapshot(""), 250);
  }
}

// Slot size is decided ONLY by room.css (.room-share > * { flex: 1 1 0 }), so
// the whiteboard shares the area equally with files, screen shares, anything
// else that wants the stage.
function wbOnBoxResize() {
  // While locally "fullscreen" (wbFocused) the enlarged slot is a view-only
  // state. Do NOT reshape/grow the shared logical board here: wbOwnerFit()
  // would derive a new aspect from the enlarged box and broadcast it to every
  // participant. Just re-fit the existing board into the bigger box.
  if (wbIsOwner && !wbFocused) wbOwnerFit();
  wbLayoutPage();
}

// ---- persistence ------------------------------------------------------------

function wbPersist() {
  if (wbForgotten) return;
  try {
    localStorage.setItem(
      WB_STORE_KEY,
      JSON.stringify({
        owner: wbIsOwner,
        visible: !wbBox().classList.contains("hidden"),
        snap: wbBoard?.editor.store.getSnapshot() ?? null,
        size: wbLogicalSize,
        t: Date.now(),
      }),
    );
  } catch {}
}

function wbReadPersisted() {
  try {
    return JSON.parse(localStorage.getItem(WB_STORE_KEY)) || null;
  } catch {
    return null;
  }
}

function wbSchedulePersist() {
  clearTimeout(wbSaveTimer);
  wbSaveTimer = setTimeout(wbPersist, 400);
}

// Wipe all local whiteboard state (called on leave / close-room / kick).
function whiteboardForget() {
  wbForgotten = true;
  clearTimeout(wbSaveTimer);
  clearTimeout(wbSendTimer);
  clearTimeout(wbGrowTimer);
  try {
    localStorage.removeItem(WB_STORE_KEY);
  } catch {}
  wbBox().classList.add("hidden");
}

// ---- creation & visibility ---------------------------------------------------

// Create the Quickdraw board on first reveal. `asOwner` decides read-only.
function wbEnsure(asOwner) {
  if (wbBoard) return wbBoard;
  wbIsOwner = asOwner;

  if (asOwner) {
    // first time as owner: the board takes the shape of its slot
    if (!wbLogicalSize) {
      const c = wbContainerSize();
      wbLogicalSize =
        c.w > 50 && c.h > 50
          ? { w: WB_DEFAULT_SIZE.w, h: Math.round((WB_DEFAULT_SIZE.w * c.h) / c.w) }
          : { ...WB_DEFAULT_SIZE };
    }
  }

  wbBoard = createQuickdraw({
    container: wbEnsurePage(),
    theme: "light",
    grid: "none",
    readonly: !asOwner, // viewers cannot draw
  });
  wbLockCamera();

  // any space around the board (viewer slot of a different shape) is plain paper
  const paper = wbBoard.editor.theme.background;
  wbBox().style.background = paper; // dynamic: comes from the Quickdraw theme
  wbPage.style.background = paper;
  wbFitCamera();

  // Viewers cannot draw: lock the Quickdraw page (canvas + its chrome). The
  // fullscreen toggle is a sibling of wbPage inside wbBox, so it must stay
  // interactive for every user — do NOT put inert on wbBox itself.
  wbPage.inert = !asOwner;

  if (asOwner) {
    // every drawing change: persist locally (debounced) + broadcast (throttled)
    wbBoard.editor.store.listen(
      () => {
        wbSchedulePersist();
        if (wbSendTimer) return;
        wbSendTimer = setTimeout(() => {
          wbSendTimer = null;
          wbOwnerFit();
          wbBroadcastSnapshot("");
        }, 300);
      },
      { source: "user" },
    );
  }

  if (!wbBoxObserver) {
    // the slot can change size (sidebar collapse, mobile drawer, …)
    wbBoxObserver = new ResizeObserver(wbOnBoxResize);
    wbBoxObserver.observe(wbBox());
    window.addEventListener("resize", wbOnBoxResize);
  }

  window.whiteboard = wbBoard; // console / debugging handle
  return wbBoard;
}

// Show the whiteboard (and create it if needed).
function wbReveal(asOwner) {
  wbBox().classList.remove("hidden");
  wbEnsure(asOwner);
  wbOnBoxResize();
  requestAnimationFrame(wbOnBoxResize); // again after layout has settled
}

// ---- transport: logical size travels with every snapshot --------------------
// Small snapshots go as one usermessage. Big ones are split into chunks:
// begin (announce tid,n,show,size) → chunk × n → end. The receiver reassembles
// and applies. Transfers older than 15 s are garbage-collected.

function wbBroadcastSnapshot(dest, show = false) {
  if (!wbBoard) return;

  const size = wbLogicalSize || wbContainerSize();
  const snap = wbBoard.editor.store.getSnapshot();
  const json = JSON.stringify(snap);

  if (json.length <= WB_CHUNK) {
    wbSend(show ? "whiteboard-show" : "whiteboard-snapshot", dest, { size, snap });
    return;
  }

  const tid = ++wbTransferSeq;
  const n = Math.ceil(json.length / WB_CHUNK);
  wbSend("whiteboard-begin", dest, { tid, n, show, size });
  for (let i = 0; i < n; i++)
    wbSend("whiteboard-chunk", dest, {
      tid,
      i,
      s: json.slice(i * WB_CHUNK, (i + 1) * WB_CHUNK),
    });
  wbSend("whiteboard-end", dest, { tid });
}

// The toolbar button. First click: reveal (and, if I am the operator, take
// ownership + restore my saved drawing). Second click: hide it for everybody.
function toggleWhiteboard() {
  if (wbBox().classList.contains("hidden")) {
    const fresh = !wbBoard;
    const p = wbReadPersisted();
    if (fresh && p?.owner && p.size) wbSetLogicalSize(p.size);
    wbReveal(true); // operators toggle it; viewers only receive whiteboard-show
    if (fresh && p?.owner && p.snap) wbBoard.editor.store.loadSnapshot(p.snap, "remote");
    wbPersist();
    wbBroadcastSnapshot("", true);
  } else {
    wbBox().classList.add("hidden");
    wbPersist();
    wbSend("whiteboard-hide", "", true);
  }
}

// ── In-stage fullscreen ("focus") toggle ─────────────────────────────────────
//
// This is a LOCAL view preference — it is never broadcast and needs no
// permission, so every user (including read-only participants) can use it.
// When focused, .wb-focused on .room-share makes the whiteboard the only
// visible stage child: files, screen shares and promoted cams are hidden with
// CSS, NOT removed. Toggling again drops the class and they reappear exactly
// as they were, still playing. The board itself re-fits through the existing
// ResizeObserver → wbOnBoxResize() path.

function wbSyncFsBtn() {
  if (!wbFsBtn) return;
  wbFsBtn.classList.toggle("is-focused", wbFocused);
  wbFsBtn.setAttribute("aria-pressed", String(wbFocused));
  setTitle(
    wbFsBtn,
    wbFocused
      ? "خروج از حالت تمام‌صفحه و نمایش سایر محتوا"
      : "تمام‌صفحه کردن تخته در فضای اشتراک‌گذاری",
  );
}

function setWbFocused(on) {
  const box = wbBox();
  if (!box || !shareArea) return;
  // A hidden board can never be the focused stage item.
  on = !!on && !box.classList.contains("hidden") && !box.hidden;
  if (wbFocused === on) {
    wbSyncFsBtn();
    return;
  }
  wbFocused = on;
  shareArea.classList.toggle("wb-focused", on);
  // Only one stage item can own the stage: drop any focused file slot.
  if (on && focusedSlotId) setSlotFocused(null);
  wbSyncFsBtn();
  // The flex slot just changed size. The ResizeObserver normally refits the
  // paper; schedule one more pass for the same-frame / no-resize case.
  requestAnimationFrame(() => wbOnBoxResize());
}

// Build the floating corner button once. It is a direct child of wbBox but a
// sibling of the inert wbPage, hence clickable for viewers too.
function wbCreateFsButton() {
  const box = wbBox();
  if (!box || wbFsBtn) return wbFsBtn;
  wbFsBtn = document.createElement("button");
  wbFsBtn.type = "button";
  wbFsBtn.className = "wb-fs-btn";
  wbFsBtn.setAttribute("aria-pressed", "false");
  wbFsBtn.setAttribute("aria-label", "تمام‌صفحه کردن تخته در فضای اشتراک‌گذاری");
  wbFsBtn.innerHTML =
    `<span class="wb-fs-enter" aria-hidden="true">${SVG_EXPAND}</span>` +
    `<span class="wb-fs-exit" aria-hidden="true">${SVG_COMPRESS}</span>`;
  wbFsBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation(); // never reach the board canvas / slot handlers
    setWbFocused(!wbFocused);
  });
  box.appendChild(wbFsBtn);
  wbSyncFsBtn();
  return wbFsBtn;
}

wbCreateFsButton();

// ── The toolbar button (used to live in room.html's inline module) ───────────
//   • click                 → toggleWhiteboard()
//   • .active class (blue)  → mirrors "the board is visible". The board can be
//     shown/hidden from several places (the click below, an incoming
//     "whiteboard-show", whiteboardForget, …) so a MutationObserver on the
//     container's class/hidden attribute keeps the button in sync — no caller
//     has to remember to update the button itself.

const wbBtn = $("btn-whiteboard");
if (wbBtn && wbBox()) {
  wbBtn.addEventListener("click", toggleWhiteboard);

  const syncWbBtn = () => {
    const box = wbBox();
    const isHidden = !box || box.classList.contains("hidden") || box.hidden;
    wbBtn.classList.toggle("active", !!box && !isHidden);
    // If the board disappears (toolbar toggle, remote hide, owner leave, …)
    // while it fills the stage, leave focus mode so the other stage items
    // are not left hidden behind an empty stage.
    if (isHidden && wbFocused) setWbFocused(false);
  };
  new MutationObserver(syncWbBtn).observe(wbBox(), {
    attributes: true,
    attributeFilter: ["class", "hidden"], // the only two things that change
  });
  syncWbBtn(); // initial state (the board starts hidden → button not active)
}

// A newcomer arrived: give them the current drawing (if I own the board).
function sendWhiteboardState(userId) {
  if (!wbIsOwner || wbBox().classList.contains("hidden")) return;
  wbBroadcastSnapshot(userId, true);
}

// Restore the board after a refresh: only if it was visible and owned by me.
function whiteboardRestore() {
  if (wbRestored || wbIsOwner) return;
  if (!canPresent) return; // participants have no whiteboard to restore

  const p = wbReadPersisted();
  if (!p?.owner || !p.visible) return;
  wbRestored = true;

  if (p.size) wbSetLogicalSize(p.size);
  wbReveal(true);
  if (p.snap) wbBoard.editor.store.loadSnapshot(p.snap, "remote");
  wbBroadcastSnapshot("", true);
  wbPersist();
}

// Viewers: the owner disappeared → hide the board.
function whiteboardOwnerLeft(id) {
  if (!wbIsOwner && wbOwnerId && id === wbOwnerId) {
    wbBox().classList.add("hidden");
    wbOwnerId = null;
  }
}

// A "whiteboard-*" usermessage arrived (called from sc.onusermessage, 04).
function whiteboardRemote(kind, value, from) {
  if (wbIsOwner) return; // my own board is authoritative
  try {
    if (kind === "whiteboard-show" && value) {
      wbOwnerId = from;
      wbSetLogicalSize(value.size);
      wbReveal(false);
      if (value.snap) wbBoard.editor.store.loadSnapshot(value.snap, "remote");
    } else if (kind === "whiteboard-hide") {
      wbBox().classList.add("hidden");
    } else if (kind === "whiteboard-snapshot" && value) {
      wbSetLogicalSize(value.size);
      if (!wbBoard) wbReveal(false);
      wbBoard.editor.store.loadSnapshot(value.snap, "remote");
    } else if (kind === "whiteboard-begin" && value) {
      // a chunked transfer starts
      wbIncoming.set(value.tid, {
        n: value.n,
        parts: new Array(value.n),
        show: value.show,
        size: value.size,
        from,
        t: Date.now(),
      });
    } else if (kind === "whiteboard-chunk" && value) {
      const tr = wbIncoming.get(value.tid);
      if (tr) tr.parts[value.i] = value.s;
    } else if (kind === "whiteboard-end" && value) {
      // all chunks in → join, parse, apply
      const tr = wbIncoming.get(value.tid);
      wbIncoming.delete(value.tid);
      if (!tr || tr.parts.some((p) => p == null)) return; // incomplete → drop
      const snap = JSON.parse(tr.parts.join(""));
      wbSetLogicalSize(tr.size);
      if (tr.show) {
        wbOwnerId = tr.from;
        wbReveal(false);
      }
      if (!wbBoard) wbReveal(false);
      wbBoard.editor.store.loadSnapshot(snap, "remote");
    }
  } catch (err) {
    console.error("[wb] apply failed", kind, err);
  }
  // garbage-collect abandoned transfers after 15 s
  for (const [tid, tr] of wbIncoming) if (Date.now() - tr.t > 15000) wbIncoming.delete(tid);
}

// On load: try to restore the board; save it when the page goes away.
whiteboardRestore();
window.addEventListener("pagehide", wbPersist);

// =============================================================================
// 28. SIDEBAR PANELS — collapse the Users / Chat panels (formerly ui.js)
// =============================================================================
//
// Each panel header has a .collapse-toggle button with a chevron. Clicking it
// toggles the class "collapsed" on the panel; CSS does the rest (hides the
// body, rotates the chevron, reflows the flex column).
// Event delegation: the toggle buttons are moved around by other sections, so
// we listen on document instead of binding each button.

function togglePanel(button) {
  const panel = button.closest(".room-users, .room-chat");
  if (!panel) return;

  const collapsed = panel.classList.toggle("collapsed");

  button.setAttribute("aria-expanded", String(!collapsed));
  button.setAttribute("aria-label", collapsed ? "باز کردن" : "جمع کردن");
}

function handleSidebarClick(event) {
  const button = event.target.closest(".collapse-toggle");
  if (button) togglePanel(button);
}

document.addEventListener("click", handleSidebarClick);

// Desktop: collapse the whole sidebar from the header
const sidebarToggle = $("btn-sidebar-toggle");
if (sidebarToggle) {
  const applyCollapsed = (collapsed) => {
    roomEl.classList.toggle("sidebar-collapsed", collapsed);
    sidebarToggle.classList.toggle("active", collapsed);
    sidebarToggle.setAttribute(
      "aria-label",
      collapsed ? "نمایش نوار کنار" : "مخفی کردن نوار کنار",
    );
  };
  sidebarToggle.addEventListener("click", () => {
    const collapsed = !roomEl.classList.contains("sidebar-collapsed");
    applyCollapsed(collapsed);
    try {
      localStorage.setItem(`xroom:sidebar:${group}`, collapsed ? "1" : "0");
    } catch {}
  });
  // remember the choice across refreshes (optional — delete these 2 lines if unwanted)
  try {
    applyCollapsed(localStorage.getItem(`xroom:sidebar:${group}`) === "1");
  } catch {}
}

// =============================================================================
// 29. PUBLIC BRIDGES — names other scripts / room.html may still call
// =============================================================================
//
// Before the merge these were separate files and talked to each other through
// window.* globals. Everything inside room.js now uses direct function calls;
// the aliases below are kept only so that markup (e.g. an inline onclick on
// the whiteboard button) or older helper scripts keep working.

window.whiteboardToggle = toggleWhiteboard; // e.g. onclick="whiteboardToggle()" in room.html
window.whiteboardForget = whiteboardForget;
window.whiteboardRestore = whiteboardRestore;
window.whiteboardOwnerLeft = whiteboardOwnerLeft;
window.xroomCanOp = () => canOp;
window.xroomCanPresent = () => canPresent;
window.xroomPresentForget = forgetPresent;

