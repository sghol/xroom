// static/js/session.js
const group = JSON.parse(document.getElementById("galene-group").textContent);
const token = JSON.parse(document.getElementById("galene-token").textContent);
const wsUrl = JSON.parse(document.getElementById("galene-ws").textContent);
const allowRecording = JSON.parse(document.getElementById("room-allow-recording").textContent);

const sc = new ServerConnection();
window.sc = sc;

const screenArea = document.querySelector(".room-share");

let joined = false;
let canPresent = false;
let canOp = false;
let granted = null; // null = no restriction info (role-based presenters get all tools)
let screenStream = null; // upstream for the screen share, if active
let camStream = null; // upstream for the camera, if active
let micStream = null; // upstream for the microphone, if active
let manualLeave = false;
const publicChatEl = document.getElementById("room-public-chat");
let publicChat = publicChatEl ? JSON.parse(publicChatEl.textContent) : false;

const $ = (id) => document.getElementById(id);
function notify(text, type = "warn") {
  let box = $("toasts");
  if (!box) {
    box = document.createElement("div");
    box.id = "toasts";
    box.setAttribute("role", "status");
    box.setAttribute("aria-live", "polite");
    box.style.cssText =
      "position:fixed;top:1rem;left:50%;transform:translateX(-50%);z-index:3000;" +
      "display:flex;flex-direction:column;align-items:center;gap:.5rem;" +
      "max-width:min(92vw,28rem);pointer-events:none;";
    document.body.appendChild(box);
  }

  // same message again: replace it instead of stacking duplicates
  [...box.children].forEach((c) => c.textContent === text && c.remove());
  while (box.children.length >= 3) box.firstChild.remove();

  const colors = { info: "#2563eb", success: "#198754", warn: "#d97706", error: "#dc2626" };
  const t = document.createElement("div");
  t.dir = "auto";
  t.textContent = text;
  t.style.cssText =
    "pointer-events:auto;cursor:pointer;padding:.6rem 1rem;border-radius:.5rem;" +
    "background:#1f2937;color:#fff;font-size:.9rem;line-height:1.4;" +
    `border-inline-start:4px solid ${colors[type] || colors.warn};` +
    "box-shadow:0 8px 24px rgba(0,0,0,.35);opacity:0;transform:translateY(-8px);" +
    "transition:opacity .2s,transform .2s;";
  box.appendChild(t);
  requestAnimationFrame(() => {
    t.style.opacity = "1";
    t.style.transform = "none";
  });

  const close = () => {
    t.style.opacity = "0";
    t.style.transform = "translateY(-8px)";
    setTimeout(() => t.remove(), 200);
  };
  t.addEventListener("click", close);
  setTimeout(close, 5000);
}

// who can see what tool
function applyTools() {
  const mic = canPresent && (granted ? granted.mic : true);
  const cam = canPresent && (granted ? granted.cam : true);
  const screen = canPresent && !granted && !!navigator.mediaDevices?.getDisplayMedia;
  $("btn-mic").hidden = !mic;
  $("btn-cam").hidden = !cam;
  $("btn-screen").hidden = !screen;
  $("btn-whiteboard").hidden = !canPresent || !!granted;
  $("btn-files").hidden = !canPresent || !!granted;
  if (!mic) stopMic();
  if (!cam) stopCamera();
  if (!screen) stopScreenShare();
}

// ====================
// Connection
// ====================
sc.onconnected = function () {
  this.join(group, "user", { type: "token", token: token });
};

// onjoined
sc.onjoined = function (kind, g, perms) {
  if (kind === "join" || kind === "change") {
    joined = true;
    // canPresent is now set by the socket handler using m.permissions (authoritative)
    if (kind === "join") {
      sc.request({ "": ["audio", "video"], screenshare: ["audio", "video"] });
    }
  } else {
    joined = false;
  }
};

// onclosed
sc.onclose = function (code, reason) {
  const wasInRoom = joined;
  joined = false;
  console.warn("connection closed:", code, reason);
  if (manualLeave || !wasInRoom) return;
  // network hiccup → just reload. No logout, ever.
  setTimeout(() => location.reload(), 1500);
};

// refresh/close of the tab must not trigger anything
window.addEventListener("pagehide", () => {
  manualLeave = true;
});

// ====================================================
// Receiving streams (screen share, camera, microphone)
// ====================================================
sc.ondownstream = function (stream) {
  stream.onclose = function () {
    document.getElementById("v-" + stream.id)?.remove();
    syncCams();
  };

  stream.ondowntrack = function () {
    const isAudioOnly = stream.label === "microphone";
    const isCamera = stream.label === "camera";

    let el = document.getElementById("v-" + stream.id);
    if (!el) {
      el = document.createElement(isAudioOnly ? "audio" : "video");
      el.id = "v-" + stream.id;
      el.autoplay = true;
      if (!isAudioOnly) {
        el.playsInline = true;
        el.controls = !isCamera;
      }
      const target = isAudioOnly ? document.body : isCamera ? camsArea : screenArea;
      target.appendChild(el);
      el.muted = speakerMuted; // ← the new line
      syncCams();
    }
    el.srcObject = stream.stream;
    el.play().catch(() => {});
  };
};

sc.connect(wsUrl);

// =======================
// On User Message
// =======================
// whiteboard.js is a module and may load AFTER the first messages arrive:
// buffer them here, the module drains the queues via whiteboardReady()
const wbInbox = [];
const wbStateQueue = [];
window.whiteboardRemote = (kind, value, from) => wbInbox.push([kind, value, from]);
window.whiteboardSendState = (id) => wbStateQueue.push(id);
window.whiteboardReady = (remoteFn, sendStateFn) => {
  window.whiteboardRemote = remoteFn;
  window.whiteboardSendState = sendStateFn;
  for (const [k, v, f] of wbInbox) remoteFn(k, v, f);
  wbInbox.length = 0;
  for (const id of wbStateQueue) sendStateFn(id);
  wbStateQueue.length = 0;
};
sc.onusermessage = function (id, dest, username, time, privileged, kind, ...rest) {
  if (id === sc.id) return;
  const value = rest[rest.length - 1];
  if (kind === "present-sync") {
    // only accept sync from an operator
    if (users.get(id)?.permissions.includes("op")) applyPresentSync(value);
    return;
  }
  if (!kind?.startsWith("whiteboard-")) return;
  const u = users.get(id);
  // unknown sender = user record hasn't arrived yet (join race) → accept;
  // known sender must be a presenter/operator
  if (u && !u.permissions.includes("op") && !u.permissions.includes("present")) return;
  window.whiteboardRemote?.(kind, value, id);
};
sc.onuser = function (id, kind) {
  if (kind !== "add" || id === sc.id) return;
  window.whiteboardSendState?.(id);
  // a new person joined: tell them where the presentation is right now
  const st = canOp ? currentPresentState() : null;
  if (st) sendPresentSync(st, id);
};

// ==============================
// Speaker: mute what I hear
// ==============================
let speakerMuted = false;
const spkBtn = $("btn-speaker");

function applySpeakerState() {
  document.querySelectorAll('audio[id^="v-"], video[id^="v-"]').forEach((el) => {
    if (el.id.startsWith("v-local")) return; // my own previews stay muted, or I'd get echo
    el.muted = speakerMuted;
    if (!speakerMuted) el.play().catch(() => {});
  });
  spkBtn.classList.toggle("active", !speakerMuted); // active = sound on
  spkBtn.title = speakerMuted ? "فعال‌سازی صدا" : "قطع صدا";
  spkBtn.setAttribute("aria-label", spkBtn.title);
}

spkBtn.addEventListener("click", () => {
  speakerMuted = !speakerMuted;
  applySpeakerState();
});

applySpeakerState(); // sets the starting state: sound on, so the button starts "active"

// ==============================
// Screen share
// ==============================
// what I was sharing, so a refresh can bring it back
const shareKey = `xroom:share:${group}`;
function saveShareIntent() {
  try {
    sessionStorage.setItem(
      shareKey,
      JSON.stringify({ screen: !!screenStream, cam: !!camStream, mic: !!micStream }),
    );
  } catch {}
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
function showScreenPreview(media) {
  const track = media.getVideoTracks()[0];
  const surface = track.getSettings().displaySurface; // "monitor", "window", "browser", or undefined
  const box = document.createElement("div");
  box.id = "v-local-screen";
  box.className = "local-screen";
  // a live preview of the entire screen would mirror itself, so skip it in that case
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
  screenArea.prepend(box);
}
function stopScreenShare() {
  if (screenStream) {
    screenStream.close();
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
  if (screenStream) return true;
  let media = null;
  let up = null;
  try {
    media = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    up = sc.newUpStream();
    up.label = "screenshare";
    up.stream = media;
    media.getTracks().forEach((track) => {
      if (up.labels) up.labels[track.id] = track.kind;
      up.pc.addTrack(track, media);
    });
    up.onclose = () => {
      media.getTracks().forEach((t) => t.stop());
      screenStream = null;
      $("btn-screen").classList.remove("active");
      $("v-local-screen")?.remove();
      saveShareIntent();
    };
    media.getVideoTracks()[0].onended = stopScreenShare; // user clicked Firefox's "Stop sharing"
    screenStream = up;
    showScreenPreview(media);
    $("btn-screen").classList.add("active");
    saveShareIntent();
    return true;
  } catch (err) {
    // NotAllowedError also happens when the user just cancels the picker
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
  if (screenStream) stopScreenShare(); // second click stops sharing
  else startScreenShare();
});

// ==============================
// Camera
// ==============================
const camsArea = document.querySelector(".room-cams");
const usersArea = document.querySelector(".room-users");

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
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } },
      audio: false,
    });
    up = sc.newUpStream();
    up.label = "camera";
    up.stream = media;
    media.getTracks().forEach((track) => {
      if (up.labels) up.labels[track.id] = track.kind; // only newer protocol.js has this
      up.pc.addTrack(track, media);
    });
    up.onclose = () => {
      media.getTracks().forEach((t) => t.stop()); // turns the camera light off
      camStream = null;
      $("v-local-cam")?.remove();
      $("btn-cam").classList.remove("active");
      saveShareIntent();
    };
    // small local preview (muted, so no echo)
    const preview = document.createElement("video");
    preview.id = "v-local-cam";
    preview.autoplay = true;
    preview.muted = true;
    preview.playsInline = true;
    preview.srcObject = media;
    document.querySelector(".room-cams").prepend(preview);
    camStream = up;
    $("btn-cam").classList.add("active");
    saveShareIntent();
    return true;
  } catch (err) {
    console.error("Camera failed:", err);
    notify("دوربین: " + err.name);
    media?.getTracks().forEach((t) => t.stop());
    try {
      up?.close();
    } catch (_) {}
    return false;
  }
}
$("btn-cam").addEventListener("click", () => {
  if (camStream) stopCamera(); // second click turns it off
  else startCamera();
});

// ==============================
// Microphone
// ==============================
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
      media.getTracks().forEach((t) => t.stop()); // releases the microphone
      micStream = null;
      $("btn-mic").classList.remove("active");
      saveShareIntent();
    };
    micStream = up;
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
  if (micStream) stopMic(); // second click turns it off
  else startMic();
});

// ==============================
// Survive a refresh: bring back what I was presenting
// ==============================
// cam/mic come back silently (permission is already granted); the browser
// requires one user gesture for getDisplayMedia, so screen share gets a banner
let shareRestoreDone = false;
let resumeBar = null;
function hideResumeBar() {
  resumeBar?.remove();
  resumeBar = null;
}
function showResumeBar() {
  if (resumeBar) return;
  resumeBar = document.createElement("div");
  resumeBar.dir = "rtl";
  resumeBar.style.cssText =
    "position:fixed;top:1rem;left:50%;transform:translateX(-50%);z-index:2500;" +
    "display:flex;align-items:center;gap:.75rem;padding:.6rem 1rem;border-radius:.75rem;" +
    "background:#1f2937;color:#fff;font-size:.9rem;line-height:1.4;" +
    "box-shadow:0 8px 24px rgba(0,0,0,.35);border-inline-start:4px solid #d97706;" +
    "max-width:min(92vw,30rem);";
  const msg = document.createElement("span");
  msg.textContent = "اشتراک صفحه پس از بازآوری صفحه قطع شد.";
  const go = document.createElement("button");
  go.type = "button";
  go.textContent = "ادامه اشتراک صفحه";
  go.style.cssText =
    "background:#2563eb;color:#fff;border:0;border-radius:.5rem;padding:.35rem .9rem;" +
    "cursor:pointer;font:inherit;white-space:nowrap;";
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "×";
  dismiss.setAttribute("aria-label", "بستن");
  dismiss.style.cssText =
    "background:none;border:0;color:#fff;font-size:1.25rem;line-height:1;cursor:pointer;padding:0 .25rem;";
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
  window.whiteboardRestore?.(); // module may still be loading; it also self-restores
}
// bridges for whiteboard.js (module scope can't see these locals)
window.xroomCanOp = () => canOp;
window.xroomCanPresent = () => canPresent;

// ==============================
// Leave
// ==============================
$("btn-leave").addEventListener("click", async () => {
  manualLeave = true;
  clearShareIntent();
  window.whiteboardForget?.();
  await UIRecorder.stop(); // resolves after the upload attempt
  stopScreenShare();
  stopCamera();
  stopMic();
  sc.close();
  try {
    const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
    await fetch(`/r/${group}/logout/`, {
      method: "POST",
      headers: { "X-CSRFToken": csrf },
    });
  } finally {
    window.location.href = `/c/${group}/`;
  }
});

// UI Stuff
// ==============================
// USERS
// ==============================
function roleLabel(perms) {
  if (perms.includes("op")) return "مدیر";
  if (perms.includes("present")) return "ارائه‌دهنده";
  return "";
}

// ---- User list ----
const users = new Map();
const pinnedMessages = new Map();
const SVG_USER =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-person-fill" viewBox="0 0 16 16"><path d="M3 14s-1 0-1-1 1-4 6-4 6 3 6 4-1 1-1 1zm5-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6"/></svg>';
const SVG_MENU =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M9.5 13a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0"/></svg>';
const SVG_CAM =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path fill-rule="evenodd" d="M0 5a2 2 0 0 1 2-2h7.5a2 2 0 0 1 1.983 1.738l3.11-1.382A1 1 0 0 1 16 4.269v7.462a1 1 0 0 1-1.406.913l-3.111-1.382A2 2 0 0 1 9.5 13H2a2 2 0 0 1-2-2z"/></svg>';
const SVG_MIC =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M5 3a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0z"/><path d="M3.5 6.5A.5.5 0 0 1 4 7v1a4 4 0 0 0 8 0V7a.5.5 0 0 1 1 0v1a5 5 0 0 1-4.5 4.975V15h3a.5.5 0 0 1 0 1h-7a.5.5 0 0 1 0-1h3v-2.025A5 5 0 0 1 3 8V7a.5.5 0 0 1 .5-.5"/></svg>';

// UI-only state for cam/mic grants — the backend will own the real state later
const userGrants = new Map(); // userId -> { cam, mic }
// Make the checkboxes start from the user's real state instead of always unchecked:
const getGrants = (id) =>
  userGrants.get(id) ??
  (users.get(id)?.permissions.includes("present")
    ? { cam: true, mic: true }
    : { cam: false, mic: false });

function renderUsers() {
  const reopenId = openUserMenuBtn?.dataset.userId ?? null;

  const list = [...users.values()].sort(
    (a, b) =>
      roleLabel(b.permissions).length - roleLabel(a.permissions).length ||
      a.username.localeCompare(b.username, "fa"),
  );

  usersArea.querySelector(".room-users-count").textContent = `کاربران (${list.length})`;
  const ul = usersArea.querySelector(".room-users-list");
  ul.replaceChildren();

  for (const u of list) {
    const li = document.createElement("li");
    li.className = "room-user";
    if (u.id === sc.id) li.classList.add("is-me");

    const userIcon = document.createElement("i");
    userIcon.className = "room-user-icon";
    userIcon.innerHTML = SVG_USER;
    li.appendChild(userIcon);

    // different fill color based on user
    if (u.permissions.includes("op")) userIcon.classList.add("is-op");
    else if (u.permissions.includes("present")) userIcon.classList.add("is-presenter");

    const name = document.createElement("span");
    name.className = "room-user-name";
    name.textContent = u.username || "—";
    li.appendChild(name);

    // presenters see the menu on other users' rows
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

    ul.appendChild(li);
  }

  if (reopenId) {
    const nb = ul.querySelector(`.user-menu-btn[data-user-id="${reopenId}"]`);
    if (nb) {
      openUserMenuBtn = nb;
      nb.setAttribute("aria-expanded", "true");
    } else closeUserMenu();
  }
}

// ---- Menu open / close / action ----
let openUserMenu = null;
let openUserMenuBtn = null;

function closeUserMenu() {
  if (!openUserMenu) return;
  openUserMenu.remove();
  openUserMenu = null;
  if (openUserMenuBtn) {
    openUserMenuBtn.setAttribute("aria-expanded", "false");
    openUserMenuBtn = null;
  }
}

function openUserMenuFor(btn, user) {
  if (openUserMenuBtn === btn) return closeUserMenu();
  closeUserMenu();

  const grants = getGrants(user.id);

  const menu = document.createElement("div");
  menu.className = "user-menu";
  menu.setAttribute("role", "menu");

  const header = document.createElement("div");
  header.className = "user-menu-header";
  header.textContent = user.username || "—";
  menu.appendChild(header);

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
    cb.dataset.action = action;
    cb.dataset.userId = user.id;

    const iconWrap = document.createElement("span");
    iconWrap.innerHTML = icon;

    const text = document.createElement("span");
    text.textContent = label;

    item.append(cb, iconWrap.firstChild, text);
    menu.appendChild(item);
  }

  // only operator can do
  if (!user.permissions.includes("op")) {
    // Visual separator
    const sep = document.createElement("div");
    sep.style.cssText = "height: 1px; background: var(--natural-200); margin: 4px 0;";
    menu.appendChild(sep);

    // Kick button
    const kickItem = document.createElement("div");
    kickItem.className = "user-menu-item";
    kickItem.setAttribute("role", "menuitem");
    kickItem.style.color = "var(--red-500)"; // Danger color
    kickItem.style.cursor = "pointer";

    const kickIcon = document.createElement("span");
    // Placeholder SVG (door/exit). Replace the <path> with your own later!
    kickIcon.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path fill-rule="evenodd" d="M10 12.5a.5.5 0 0 1-.5.5h-8a.5.5 0 0 1-.5-.5v-9a.5.5 0 0 1 .5-.5h8a.5.5 0 0 1 .5.5v2a.5.5 0 0 0 1 0v-2A1.5 1.5 0 0 0 9.5 2h-8A1.5 1.5 0 0 0 0 3.5v9A1.5 1.5 0 0 0 1.5 14h8a1.5 1.5 0 0 0 1.5-1.5v-2a.5.5 0 0 0-1 0z"/><path fill-rule="evenodd" d="M15.854 8.354a.5.5 0 0 0 0-.708l-3-3a.5.5 0 0 0-.708.708L14.293 7.5H5.5a.5.5 0 0 0 0 1h8.793l-2.147 2.146a.5.5 0 0 0 .708.708z"/></svg>';

    const kickText = document.createElement("span");
    kickText.textContent = "اخراج از اتاق";

    kickItem.append(kickIcon.firstChild, kickText);

    kickItem.addEventListener("click", (e) => {
      e.stopPropagation(); // Prevent outside click handler from interfering
      if (confirm(`آیا از اخراج "${user.username}" اطمینان دارید؟`)) {
        console.log("Sending kick action to user:", user.id); // ← Debug log
        sendUserAction("kick", user.id); // Uses your existing Galene helper
        closeUserMenu();
      }
    });

    menu.appendChild(kickItem);

    // ban user item
    if (user.key) {
      const banSep = document.createElement("div");
      banSep.style.cssText = "height: 1px; background: var(--natural-200); margin: 4px 0;";
      menu.appendChild(banSep);

      const banItem = document.createElement("div");
      banItem.className = "user-menu-item";
      banItem.setAttribute("role", "menuitem");
      banItem.style.color = "var(--red-500)";
      banItem.style.cursor = "pointer";
      banItem.textContent = "مسدود کردن";

      banItem.addEventListener("click", async (e) => {
        e.stopPropagation();

        if (!confirm(`آیا از مسدود کردن "${user.username}" اطمینان دارید؟`)) {
          return;
        }

        const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];

        const res = await fetch(`/r/${group}/ban/`, {
          method: "POST",
          headers: {
            "X-CSRFToken": csrf,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: `user_key=${encodeURIComponent(user.key)}`,
        }).catch(() => null);

        if (!res || !res.ok) {
          notify("خطا در مسدودسازی");
          return;
        }

        // Disconnect now. Your existing kicked listener redirects them to logout.
        sendUserAction("kick", user.id);
        closeUserMenu();
      });

      menu.appendChild(banItem);
    }
  }

  document.body.appendChild(menu);

  // position under the button, flip if it would overflow
  const r = btn.getBoundingClientRect();
  const m = 6;
  const mr = menu.getBoundingClientRect();
  let top = r.bottom + m;
  let left = r.left;
  if (left + mr.width > innerWidth - m) left = r.right - mr.width;
  if (left < m) left = m;
  if (top + mr.height > innerHeight - m) top = r.top - mr.height - m;
  if (top < m) top = m;
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;

  openUserMenu = menu;
  openUserMenuBtn = btn;
  btn.setAttribute("aria-expanded", "true");
}

// open from the three-dot button; close on any outside click
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".user-menu-btn");
  if (btn) {
    const user = users.get(btn.dataset.userId);
    if (user) openUserMenuFor(btn, user);
    return;
  }
  if (e.target.closest(".user-menu")) return; // inside clicks handled by change
  closeUserMenu();
});

// checkbox toggles
document.addEventListener("change", (e) => {
  const cb = e.target;
  if (!cb.matches?.('.user-menu input[type="checkbox"]')) return;
  const { action, userId } = cb.dataset;
  const grants = getGrants(userId);
  grants[action] = cb.checked;
  userGrants.set(userId, grants);
  cb.closest(".user-menu-item").setAttribute("aria-checked", String(cb.checked));
  handleUserMenuAction(action, userId, cb.checked);
});

// Escape closes and returns focus to the trigger
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openUserMenu) {
    closeUserMenu();
    openUserMenuBtn?.focus();
  }
});

// Allow mic/cam for user
const CTRL = "@@xroom:";

function sendUserAction(kind, dest) {
  if (typeof sc.userAction === "function") sc.userAction(kind, dest);
  else sc.send({ type: "useraction", source: sc.id, dest, kind });
}

function handleUserMenuAction(action, userId, enabled) {
  const user = users.get(userId);
  if (!user || !canOp) return;

  const g = getGrants(userId); // already updated by your change handler
  const hasPresent = user.permissions.includes("present");
  const shouldPresent = g.mic || g.cam;

  // 1) tell their page which tools to show (before the permission flips)
  sc.chat("", userId, `${CTRL}grant:${JSON.stringify({ mic: g.mic, cam: g.cam })}`);

  // 2) the real permission, enforced by Galene
  if (shouldPresent && !hasPresent) sendUserAction("present", userId);
  if (!shouldPresent && hasPresent) sendUserAction("unpresent", userId);
}

function parseUser(raw = "") {
  const m = raw.match(/^(.*)#([mg][0-9a-f]+)$/);
  return m ? { name: m[1], key: m[2] } : { name: raw, key: "" }; // "RECORDING" has no key
}

sc.socket.addEventListener("message", (e) => {
  let m;
  try {
    m = JSON.parse(e.data);
  } catch {
    return;
  }
  if (m.type === "usermessage" && m.kind === "kicked") {
    manualLeave = true; // stop the reload-on-close
    clearShareIntent();
    window.whiteboardForget?.();
    stopScreenShare();
    stopCamera();
    stopMic();
    window.location.href = `/r/${group}/logout/`; // flush → login page
  }
  if (m.type === "joined" && (m.kind === "join" || m.kind === "change")) {
    canRecord = (m.permissions || []).includes("record");
    canOp = (m.permissions || []).includes("op");
    canPresent = (m.permissions || []).includes("present");
    document.body.classList.toggle("can-op", canOp);
    applyTools();
    syncPresentationStopButton();
    renderUsers();
    // Hide button if room doesn't allow recording OR user lacks Galene permissions
    recBtn.hidden = !allowRecording || !(canRecord || canOp);
    restoreAfterRefresh();
  }
  if (m.type !== "user") return;
  if (m.kind === "delete") {
    users.delete(m.id);
    window.whiteboardOwnerLeft?.(m.id); // owner gone → no dead boards on viewers
  } else {
    const p = parseUser(m.username || "");
    users.set(m.id, { id: m.id, username: p.name, key: p.key, permissions: m.permissions || [] });
  }
  renderUsers();
});

// =============================
// PIN / Del Chat ui
// =============================
let openChatMenu = null;
let openChatMenuBtn = null;

function closeChatMenu() {
  if (!openChatMenu) return;
  openChatMenu.remove();
  openChatMenu = null;
  if (openChatMenuBtn) {
    openChatMenuBtn.setAttribute("aria-expanded", "false");
    openChatMenuBtn = null;
  }
}

function openChatMenuFor(btn, msgId, isPinned) {
  if (openChatMenuBtn === btn) return closeChatMenu();
  closeChatMenu();

  const menu = document.createElement("div");
  menu.className = "user-menu chat-menu";
  menu.setAttribute("role", "menu");

  const pinItem = document.createElement("div");
  pinItem.className = "user-menu-item";
  pinItem.setAttribute("role", "menuitem");
  pinItem.style.cursor = "pointer";
  pinItem.textContent = isPinned ? "برداشتن پین" : "پین کردن";
  pinItem.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePin(msgId, !isPinned);
  });
  menu.appendChild(pinItem);

  const delItem = document.createElement("div");
  delItem.className = "user-menu-item";
  delItem.setAttribute("role", "menuitem");
  delItem.style.color = "var(--red-500)";
  delItem.style.cursor = "pointer";
  delItem.textContent = "حذف";
  delItem.addEventListener("click", (e) => {
    e.stopPropagation();
    deleteMessage(msgId);
  });
  menu.appendChild(delItem);

  document.body.appendChild(menu);

  const r = btn.getBoundingClientRect();
  const margin = 6;
  const mr = menu.getBoundingClientRect();
  let top = r.bottom + margin;
  let left = r.left;
  if (left + mr.width > innerWidth - margin) left = r.right - mr.width;
  if (left < margin) left = margin;
  if (top + mr.height > innerHeight - margin) top = r.top - mr.height - margin;
  if (top < margin) top = margin;
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;

  openChatMenu = menu;
  openChatMenuBtn = btn;
  btn.setAttribute("aria-expanded", "true");
}

document.addEventListener("click", (e) => {
  if (e.target.closest(".chat-menu")) return;
  if (e.target.closest(".chat-actions-btn")) return;
  closeChatMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openChatMenu) {
    closeChatMenu();
    openChatMenuBtn?.focus();
  }
});

async function deleteMessage(id) {
  closeChatMenu();
  if (!confirm("آیا از حذف این پیام اطمینان دارید؟")) return;

  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  const res = await fetch(`/r/${group}/chat/${id}/delete/`, {
    method: "POST",
    headers: { "X-CSRFToken": csrf },
  }).catch(() => null);

  if (!res || !res.ok) return notify("خطا در حذف پیام");
  removeChatMessage(id);
  sc.chat("", "", `${CTRL}del:${id}`);
}

function removeChatMessage(id) {
  document.querySelector(`.chat-msg[data-id="${id}"]`)?.remove();
  pinnedMessages.delete(id);
  renderPinnedStrip();
}

async function togglePin(id, pinned) {
  closeChatMenu();

  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  const res = await fetch(`/r/${group}/chat/${id}/pin/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRFToken": csrf },
    body: JSON.stringify({ pinned }),
  }).catch(() => null);

  if (!res || !res.ok) return notify("خطا در پین کردن");

  const data = await res.json();
  applyPinToMessage(id, pinned, data.name, data.text);

  const encoded = encodeURIComponent(
    JSON.stringify({ name: data.name, text: data.text, time: data.time }),
  );
  sc.chat("", "", `${CTRL}pin:${id}:${pinned ? 1 : 0}:${encoded}`);
}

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

// =======================
// Chat
// =======================
async function saveChat(text, toKey, toName) {
  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  return fetch(`/r/${group}/chat/send/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRFToken": csrf },
    body: JSON.stringify({ text, to_key: toKey, to_name: toName }),
  })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
}

fetch(`/r/${group}/chat/`)
  .then((r) => r.json())
  .then(({ public_chat, messages }) => {
    if (typeof public_chat === "boolean") {
      publicChat = public_chat;
      syncPublicChatUI();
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

const chatLog = document.querySelector(".chat-log");
const chatForm = document.querySelector(".chat-form");
const chatInput = document.querySelector(".chat-input");
const chatTo = document.querySelector(".chat-to");

const isPresenterPerms = (perms) => perms.includes("op");

function addChat({ id, name, text, time, mine, priv, toName, pinned }) {
  const row = document.createElement("div");
  row.className = "chat-msg" + (mine ? " mine" : "");
  if (id) row.dataset.id = id;

  if (pinned) {
    row.classList.add("pinned");
    if (id) pinnedMessages.set(id, { name: name || "—", text: text || "" });
  }

  // ---- head ----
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

  // ---- body ----
  const body = document.createElement("div");
  body.className = "chat-text";
  const urlRegex = /(https?:\/\/[^\s<]+)/g;
  for (const part of text.split(urlRegex)) {
    if (urlRegex.test(part)) {
      const a = document.createElement("a");
      a.href = part;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.style.color = "#00FF00";
      a.style.textDecoration = "underline";
      a.textContent = part;
      body.appendChild(a);
    } else {
      body.appendChild(document.createTextNode(part));
    }
  }

  row.append(head, body);
  chatLog.appendChild(row);
  while (chatLog.children.length > 200) chatLog.firstChild.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
}

// presenter's "send to" dropdown: everyone, or one person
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

// sending
let lastSent = 0;
chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!joined) return notify("هنوز به اتاق وصل نشده‌اید");
  const text = chatInput.value.trim();
  if (!text) return;
  if (Date.now() - lastSent < 1000) return;
  lastSent = Date.now();
  chatInput.value = "";

  let toKey = "",
    toName = "",
    priv = false,
    destIds = [];

  if (canOp) {
    const dest = chatTo.value; // "" = broadcast, otherwise Galene user id
    if (!dest) {
      destIds = [""];
    } else {
      const target = users.get(dest);
      toKey = target?.key || "";
      toName = target?.username || "";
      priv = true;
      destIds = [dest];
    }
  } else {
    if (publicChat) {
      toKey = "";
      toName = "";
      priv = false;
      destIds = [""]; // broadcast — everyone
    } else {
      const presenters = [...users.values()].filter((u) => isPresenterPerms(u.permissions));
      if (!presenters.length) return notify("مدرس در اتاق نیست");
      toKey = "presenters";
      toName = "مدرس";
      priv = true;
      destIds = presenters.map((p) => p.id);
    }
  }

  const saved = await saveChat(text, toKey, toName);
  if (!saved?.id) return notify("خطا در ارسال پیام");

  const payload = `@@mid:${saved.id}@@${text}`;
  destIds.forEach((id) => sc.chat("", id, payload));

  addChat({
    id: saved.id,
    text,
    time: Date.now(),
    mine: true,
    priv,
    toName,
  });
});

// receiving
sc.socket.addEventListener("message", (e) => {
  let m;
  try {
    m = JSON.parse(e.data);
  } catch {
    return;
  }
  if (m.type !== "chat" || !m.value) return;

  // ---- control channel: @@xroom:<verb>... ----
  if (m.value.startsWith(CTRL)) {
    const from = users.get(m.source);
    if (!from || !from.permissions.includes("op")) return;
    const payload = m.value.slice(CTRL.length);

    if (payload.startsWith("grant:")) {
      try {
        granted = JSON.parse(payload.slice(6));
      } catch {
        return;
      }
      applyTools();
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
        // If we're pinning a message we never saw live, add it to the log so the
        // strip click can scroll to it. After the next refresh, chat_history
        // returns it in the correct chronological position anyway.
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
    } else if (payload.startsWith("present:")) {
      const sub = payload.slice(8);
      if (sub === "stop") {
        renderPresentation(null);
      } else {
        try {
          const file = JSON.parse(decodeURIComponent(sub));
          renderPresentation(file);
        } catch {}
      }
    }
    return;
  }

  if (m.source && m.source === sc.id) return;

  // ---- normal chat: optionally strip the @@mid:<id>@@ prefix ----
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

  if (!canOp && !priv && !fromPresenter && !publicChat) return;

  addChat({
    id: msgId,
    name: sender?.username || parseUser(m.username).name,
    text: msgText,
    time: m.time,
    mine: false,
    priv,
  });
});

const pinnedStrip = document.querySelector(".chat-pinned");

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
      void el.offsetWidth;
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

// =============================
// Upload menu (upload / list)
// =============================
let openFilesMenu = null;
let openFilesMenuBtn = null;

function closeFilesMenu() {
  if (!openFilesMenu) return;
  openFilesMenu.remove();
  openFilesMenu = null;
  if (openFilesMenuBtn) {
    openFilesMenuBtn.setAttribute("aria-expanded", "false");
    openFilesMenuBtn = null;
  }
}

function openFilesMenuFor(btn) {
  if (openFilesMenuBtn === btn) return closeFilesMenu();
  closeFilesMenu();

  const menu = document.createElement("div");
  menu.className = "user-menu files-menu";
  menu.setAttribute("role", "menu");

  const listItem = document.createElement("div");
  listItem.className = "user-menu-item";
  listItem.setAttribute("role", "menuitem");
  listItem.style.cursor = "pointer";
  listItem.textContent = "لیست فایل‌ها آپلود شده";
  listItem.addEventListener("click", (e) => {
    e.stopPropagation();
    closeFilesMenu();
    openModal(filesModal);
    loadFiles();
  });
  menu.appendChild(listItem);

  const uploadItem = document.createElement("div");
  uploadItem.className = "user-menu-item";
  uploadItem.setAttribute("role", "menuitem");
  uploadItem.style.cursor = "pointer";
  uploadItem.textContent = "آپلود فایل جدید";
  uploadItem.addEventListener("click", (e) => {
    e.stopPropagation();
    closeFilesMenu();
    openModal(uploadModal);
  });
  menu.appendChild(uploadItem);

  document.body.appendChild(menu);

  const r = btn.getBoundingClientRect();
  const margin = 6;
  const mr = menu.getBoundingClientRect();
  let top = r.bottom + margin;
  let left = r.left;
  if (left + mr.width > innerWidth - margin) left = r.right - mr.width;
  if (left < margin) left = margin;
  if (top + mr.height > innerHeight - margin) top = r.top - mr.height - margin;
  if (top < margin) top = margin;
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;

  openFilesMenu = menu;
  openFilesMenuBtn = btn;
  btn.setAttribute("aria-expanded", "true");
}

document.getElementById("btn-files")?.addEventListener("click", (e) => {
  e.stopPropagation();
  openFilesMenuFor(e.currentTarget);
});

document.addEventListener("click", (e) => {
  if (e.target.closest(".files-menu")) return;
  if (e.target.closest("#btn-files")) return;
  closeFilesMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openFilesMenu) {
    closeFilesMenu();
    openFilesMenuBtn?.focus();
  }
});

// =============================
// Chat settings menu (public chat toggle)
// =============================
let openChatSettingsMenu = null;
let openChatSettingsBtn = null;
const chatMenuBtn = document.getElementById("btn-chat-menu");
if (chatMenuBtn) chatMenuBtn.innerHTML = SVG_MENU;

function closeChatSettingsMenu() {
  if (!openChatSettingsMenu) return;
  openChatSettingsMenu.remove();
  openChatSettingsMenu = null;
  if (openChatSettingsBtn) {
    openChatSettingsBtn.setAttribute("aria-expanded", "false");
    openChatSettingsBtn = null;
  }
}

function openChatSettingsMenuFor(btn) {
  if (openChatSettingsBtn === btn) return closeChatSettingsMenu();
  closeChatSettingsMenu();

  const menu = document.createElement("div");
  menu.className = "user-menu chat-settings-menu";
  menu.setAttribute("role", "menu");

  const item = document.createElement("label");
  item.className = "user-menu-item";
  item.setAttribute("role", "menuitemcheckbox");
  item.setAttribute("aria-checked", String(publicChat));

  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = publicChat;
  cb.addEventListener("change", () => {
    item.setAttribute("aria-checked", String(cb.checked));
    togglePublicChat(cb.checked);
  });

  const text = document.createElement("span");
  text.textContent = "فعال کردن چت عمومی";

  item.append(cb, text);
  menu.appendChild(item);
  document.body.appendChild(menu);

  const r = btn.getBoundingClientRect();
  const m = 6;
  const mr = menu.getBoundingClientRect();
  let top = r.bottom + m;
  let left = r.left;
  if (left + mr.width > innerWidth - m) left = r.right - mr.width;
  if (left < m) left = m;
  if (top + mr.height > innerHeight - m) top = r.top - mr.height - m;
  if (top < m) top = m;
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;

  openChatSettingsMenu = menu;
  openChatSettingsBtn = btn;
  btn.setAttribute("aria-expanded", "true");
}

chatMenuBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  openChatSettingsMenuFor(chatMenuBtn);
});

document.addEventListener("click", (e) => {
  if (e.target.closest(".chat-settings-menu")) return;
  if (e.target.closest("#btn-chat-menu")) return;
  closeChatSettingsMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openChatSettingsMenu) {
    closeChatSettingsMenu();
    openChatSettingsBtn?.focus();
  }
});

function syncPublicChatUI() {
  if (!chatMenuBtn) return;
  chatMenuBtn.classList.toggle("is-public", publicChat);
  chatMenuBtn.title = publicChat ? "چت عمومی فعال است" : "چت خصوصی";
  chatMenuBtn.setAttribute("aria-label", chatMenuBtn.title);
}
syncPublicChatUI();

async function togglePublicChat(enabled) {
  closeChatSettingsMenu();

  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  const res = await fetch(`/r/${group}/chat/public/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRFToken": csrf },
    body: JSON.stringify({ public: enabled }),
  }).catch(() => null);

  if (!res || !res.ok) return notify("خطا در تغییر وضعیت چت");

  const data = await res.json();
  publicChat = !!data.public;
  syncPublicChatUI();
  sc.chat("", "", `${CTRL}pubchat:${publicChat ? 1 : 0}`);
  notify(publicChat ? "چت عمومی فعال شد" : "چت به حالت خصوصی بازگشت");
}

// ======================
// MOBILE VIEW
// ======================
const roomEl = document.querySelector(".room");
const sideBtn = $("btn-sidebar");
const unreadDot = sideBtn.querySelector(".badge-dot");

function setSidebar(open) {
  roomEl.classList.toggle("sidebar-open", open);
  sideBtn.classList.toggle("active", open);
  if (open) {
    unreadDot.hidden = true;
    chatLog.scrollTop = chatLog.scrollHeight; // scrolling doesn't work while the chat is hidden
  }
}

sideBtn.addEventListener("click", () => setSidebar(!roomEl.classList.contains("sidebar-open")));

function markUnread() {
  if (!roomEl.classList.contains("sidebar-open")) unreadDot.hidden = false;
}

// ======================
// Recording (client-side UI capture — ui-recorder.js)
// ======================
let canRecord = false;
const recBtn = $("btn-record");

function setRecording(on) {
  recBtn.classList.toggle("active", on);
  recBtn.title = on ? "توقف ضبط" : "ضبط کلاس";
  recBtn.setAttribute("aria-label", recBtn.title);
}

sc.socket.addEventListener("message", (e) => {
  let m;
  try {
    m = JSON.parse(e.data);
  } catch {
    return;
  }
  if (m.type === "joined" && (m.kind === "join" || m.kind === "change")) {
    canRecord = (m.permissions || []).includes("record");
    canOp = (m.permissions || []).includes("op");
    canPresent = (m.permissions || []).includes("present");
    applyTools();
    syncPresentationStopButton();
    renderUsers();
    recBtn.hidden = !(canRecord || canOp);
  }
  if (m.type === "usermessage" && m.kind === "error" && m.value) notify(m.value);
});

recBtn.addEventListener("click", () => UIRecorder.toggle());
setRecording(false);

// =============================
// Files: upload + list modals
// =============================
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

const FILE_TYPE_COLORS = {
  image: "#10b981",
  video: "#3b82f6",
  audio: "#8b5cf6",
  pdf: "#ef4444",
};

function docIcon(type) {
  const c = FILE_TYPE_COLORS[type] || "#6b7280";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="20" height="20" fill="${c}"><path d="M4 0h5.293A1 1 0 0 1 10 .293L13.707 4a1 1 0 0 1 .293.707V14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V2a2 2 0 0 1 2-2m5.5 1.5v2a1 1 0 0 0 1 1h2z"/></svg>`;
}

function fmtSize(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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

function extOf(name) {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

function typeFromExt(ext) {
  if (["jpg", "jpeg", "png", "gif", "webp", "svg"].includes(ext)) return "image";
  if (["mp4", "webm", "ogg", "mov", "mkv"].includes(ext)) return "video";
  if (["mp3", "wav", "m4a", "oga"].includes(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  return "";
}

// ---- Modal helpers ----
function openModal(el) {
  el.hidden = false;
  document.body.style.overflow = "hidden";
}
function closeModal(el) {
  el.hidden = true;
  document.body.style.overflow = "";
}

const uploadModal = document.getElementById("upload-modal");
const filesModal = document.getElementById("files-modal");

[uploadModal, filesModal].forEach((m) => {
  if (!m) return;
  m.querySelectorAll("[data-close]").forEach((btn) =>
    btn.addEventListener("click", () => closeModal(m)),
  );
  m.addEventListener("click", (e) => {
    if (e.target === m) closeModal(m); // backdrop click
  });
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (uploadModal && !uploadModal.hidden) closeModal(uploadModal);
  if (filesModal && !filesModal.hidden) closeModal(filesModal);
});

// ---- Upload modal ----
const dropzone = document.getElementById("dropzone");
const fileInput = document.getElementById("file-input");
const filePreview = document.getElementById("file-preview");
const uploadSubmit = document.getElementById("upload-submit");
const uploadProgress = document.getElementById("upload-progress");
const uploadBar = uploadProgress?.querySelector(".upload-bar");

let selectedFile = null;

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
  filePreview.querySelector("strong").textContent = file.name; // safe text set
  filePreview.querySelector(".remove-file").addEventListener("click", (e) => {
    e.preventDefault();
    fileInput.value = "";
    setSelectedFile(null);
  });

  uploadSubmit.disabled = false;
}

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

function uploadFileXHR(file) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append("file", file);
    const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/r/${group}/files/upload/`);
    xhr.setRequestHeader("X-CSRFToken", csrf);
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable || !uploadBar) return;
      uploadBar.style.width = `${Math.round((ev.loaded / ev.total) * 100)}%`;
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
    const data = await uploadFileXHR(selectedFile);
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

// ---- Files list modal ----
const filesListEl = document.getElementById("files-list");
const filesEmptyEl = document.getElementById("files-empty");

const ICON_PREVIEW =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8M1.173 8a13 13 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5s3.879 1.168 5.168 2.457A13 13 0 0 1 14.828 8q-.086.13-.195.288c-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5s-3.879-1.168-5.168-2.457A13 13 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0"/></svg>';
const ICON_PRESENT =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16"/><path d="M6.271 5.055a.5.5 0 0 1 .52.038l3.5 2.5a.5.5 0 0 1 0 .814l-3.5 2.5A.5.5 0 0 1 6 10.5v-5a.5.5 0 0 1 .271-.445"/></svg>';
const ICON_DELETE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0z"/><path d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4zM2.5 3h11V2h-11z"/></svg>';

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

  for (const f of files) {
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
    meta.textContent = `${fmtSize(f.size)} · ${fmtDate(f.uploaded_at)}`;
    info.append(name, meta);
    row.appendChild(info);

    const actions = document.createElement("div");
    actions.className = "file-actions";

    // Preview → open in new tab
    const previewBtn = document.createElement("button");
    previewBtn.type = "button";
    previewBtn.className = "file-action-btn";
    previewBtn.title = "پیش‌نمایش";
    previewBtn.setAttribute("aria-label", "پیش‌نمایش");
    previewBtn.innerHTML = ICON_PREVIEW;
    previewBtn.addEventListener("click", () => {
      window.open(f.url, "_blank", "noopener,noreferrer");
    });
    actions.appendChild(previewBtn);

    // Present → placeholder for step 4
    const presentBtn = document.createElement("button");
    presentBtn.type = "button";
    presentBtn.className = "file-action-btn";
    presentBtn.title = "ارائه به همه";
    presentBtn.setAttribute("aria-label", "ارائه به همه");
    presentBtn.innerHTML = ICON_PRESENT;
    presentBtn.addEventListener("click", () => {
      startPresentation(f);
      closeModal(filesModal);
    });
    actions.appendChild(presentBtn);

    // Delete
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "file-action-btn danger";
    deleteBtn.title = "حذف";
    deleteBtn.setAttribute("aria-label", "حذف");
    deleteBtn.innerHTML = ICON_DELETE;
    deleteBtn.addEventListener("click", async () => {
      if (!confirm(`آیا از حذف «${f.name}» اطمینان دارید؟`)) return;
      const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
      const r = await fetch(`/r/${group}/files/${f.id}/delete/`, {
        method: "POST",
        headers: { "X-CSRFToken": csrf },
      }).catch(() => null);
      if (!r || !r.ok) return notify("خطا در حذف فایل");

      const data = await r.json();
      if (data.was_presenting) {
        // file being shown was deleted — kill the overlay for everyone
        renderPresentation(null);
        sc.chat("", "", `${CTRL}present:stop`);
      }
      notify("فایل حذف شد");
      row.remove();
      if (!filesListEl.children.length) filesEmptyEl.hidden = false;
    });
    actions.appendChild(deleteBtn);

    row.appendChild(actions);
    filesListEl.appendChild(row);
  }
}

document.querySelector(".files-menu")?.remove?.(); // no-op safeguard

// =============================
// Presentation overlay
// =============================
const presentationOverlay = document.getElementById("presentation-overlay");
const presentationContent = document.getElementById("presentation-content");
const presentationStopBtn = document.getElementById("presentation-stop");

const PDFJS_BASE = window.PDFJS_BASE || "/static/vendor/pdfjs/";

let currentPresentation = null;
let renderedAsOp = null; // role the overlay was built for
let pendingSync = null; // latest operator state, applied once the element is ready
let heartbeat = null;
const media = { el: null };
const pdf = {
  doc: null,
  total: 0,
  sizes: [], // page size at scale 1: [{w, h}]
  layout: [], // top/height of every page at the current width
  pages: [], // wrapper elements
  rendered: new Map(), // page index -> { task }
  scroller: null,
  inner: null,
  label: null, // "/ total" text next to the page input
  pageInput: null, // operator's go-to-page input
  io: null,
  ro: null,
  width: 0,
  silent: false,
  pos: { page: 1, off: 0 }, // mine if operator, otherwise the operator's
  token: 0,
  zoom: 1, // 1 = fit width
  x: 0.5, // horizontal scroll position, 0..1
  baseW: 0, // scroller width the layout was built for
  builtZoom: 0,
  zoomLabel: null,
};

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

function currentPresentState() {
  const f = currentPresentation;
  if (!f) return null;
  if (f.type === "pdf") return { id: f.id, ...pdfState() };
  if (media.el) return { id: f.id, paused: media.el.paused, time: media.el.currentTime };
  return null;
}

function syncPresentationStopButton() {
  if (!presentationStopBtn) return;
  presentationStopBtn.hidden = !canOp || !currentPresentation;
  // permissions arrive after the first render (restore-on-load), so rebuild if the role changed
  if (currentPresentation && renderedAsOp !== null && renderedAsOp !== canOp) {
    renderPresentation(currentPresentation);
  }
}

function teardownPresentation() {
  clearInterval(heartbeat);
  heartbeat = null;
  pdf.token++; // invalidates any in-flight load/render
  pdf.ro?.disconnect();
  pdf.io?.disconnect();
  pdf.ro = pdf.io = null;
  for (const r of pdf.rendered.values()) r.task?.cancel();
  pdf.rendered.clear();
  pdf.doc?.destroy?.();
  pdf.doc = null;
  pdf.sizes = [];
  pdf.layout = [];
  pdf.pages = [];
  pdf.scroller = pdf.inner = pdf.label = pdf.zoomLabel = pdf.pageInput = null;
  pdf.total = pdf.width = pdf.baseW = pdf.builtZoom = 0;
  pdf.zoom = 1;
  pdf.x = 0.5;
  media.el = null;
  presentationContent.replaceChildren();
}

function renderPresentation(file) {
  if (!presentationOverlay) return;
  teardownPresentation();

  if (!file) {
    presentationOverlay.hidden = true;
    currentPresentation = null;
    pendingSync = null;
    syncPresentationStopButton();
    return;
  }

  if (pendingSync && pendingSync.id !== file.id) pendingSync = null;
  currentPresentation = file;
  renderedAsOp = canOp;

  // inline on purpose: does not depend on the stylesheet
  presentationContent.style.position = "relative";
  presentationContent.style.pointerEvents = canOp ? "" : "none"; // viewers: look, don't touch
  presentationContent.style.userSelect = canOp ? "" : "none";
  presentationOverlay.hidden = false; // visible BEFORE rendering, so sizes can be measured

  if (file.type === "image") {
    const el = document.createElement("img");
    el.src = file.url;
    el.alt = file.name || "";
    el.draggable = false;
    el.style.cssText = "max-width:100%;max-height:100%;object-fit:contain;";
    presentationContent.appendChild(el);
  } else if (file.type === "video" || file.type === "audio") {
    renderMedia(file);
  } else if (file.type === "pdf") {
    renderPdf(file);
  }

  syncPresentationStopButton();
}

// ---------- video / audio ----------
function renderMedia(file) {
  const el = document.createElement(file.type);
  el.src = file.url;
  el.preload = "auto";
  el.playsInline = true;
  if (file.type === "video") el.style.cssText = "max-width:100%;max-height:100%;background:#000;";
  else el.style.width = "min(500px, 85%)";

  if (canOp) {
    el.controls = true;
    const send = () => sendPresentSync({ id: file.id, paused: el.paused, time: el.currentTime });
    ["play", "pause", "seeked"].forEach((ev) => el.addEventListener(ev, send));
    heartbeat = setInterval(() => !el.paused && send(), 3000);
  } else {
    el.controls = false;
    el.disablePictureInPicture = true;
    el.addEventListener("loadedmetadata", () => pendingSync && applyPresentSync(pendingSync));
  }

  media.el = el;
  presentationContent.appendChild(el);
}

function showTapToPlay() {
  if (presentationContent.querySelector(".tap-to-play")) return;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "tap-to-play button button-primary";
  b.textContent = "برای پخش کلیک کنید";
  b.style.cssText =
    "position:absolute;bottom:1rem;left:50%;transform:translateX(-50%);z-index:5;pointer-events:auto;";
  b.addEventListener("click", () => {
    b.remove();
    if (pendingSync) applyPresentSync(pendingSync);
  });
  presentationContent.appendChild(b);
}

// ---------- PDF (continuous scroll, lazy-rendered pages, zoom) ----------
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 1.25;
const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(z) || 1));

function renderPdf(file) {
  if (typeof pdfjsLib === "undefined") {
    console.error("PDF.js not loaded");
    return notify("PDF.js بارگذاری نشده است");
  }

  const stage = document.createElement("div");
  stage.style.cssText = "position:absolute;inset:0;";

  const scroller = document.createElement("div");
  // ltr on purpose: RTL scrollLeft is negative and would break the horizontal sync
  scroller.style.cssText =
    "position:absolute;inset:0;direction:ltr;scrollbar-gutter:stable;outline:none;" +
    `overflow-x:${canOp ? "auto" : "hidden"};overflow-y:${canOp ? "auto" : "hidden"};`; // viewers can't scroll; JS still moves them
  if (canOp) scroller.tabIndex = 0;

  const inner = document.createElement("div");
  inner.style.margin = "0 auto"; // centred when zoomed out
  scroller.appendChild(inner);
  stage.appendChild(scroller);

  pdf.scroller = scroller;
  pdf.inner = inner;
  const same = pendingSync?.id === file.id;
  pdf.pos =
    same && pendingSync.page
      ? { page: pendingSync.page, off: pendingSync.off || 0 }
      : { page: 1, off: 0 };
  pdf.zoom = same && pendingSync.zoom ? clampZoom(pendingSync.zoom) : 1;
  pdf.x = same && typeof pendingSync.x === "number" ? pendingSync.x : 0.5;

  if (canOp) {
    stage.appendChild(buildPdfControls());
    scroller.addEventListener("scroll", onPdfScroll, { passive: true });
    scroller.addEventListener("wheel", onPdfWheel, { passive: false });
  }
  presentationContent.appendChild(stage);

  const token = ++pdf.token;
  pdfjsLib
    .getDocument({
      url: file.url,
      cMapUrl: PDFJS_BASE + "cmaps/",
      cMapPacked: true,
      standardFontDataUrl: PDFJS_BASE + "standard_fonts/",
    })
    .promise.then(async (doc) => {
      // measure every page once so the scrollbar has the right size before anything renders
      const sizes = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) =>
          doc.getPage(i + 1).then((p) => {
            const v = p.getViewport({ scale: 1 });
            return { w: v.width, h: v.height };
          }),
        ),
      );
      if (token !== pdf.token) return doc.destroy();
      pdf.doc = doc;
      pdf.total = doc.numPages;
      pdf.sizes = sizes;
      updatePdfLabel();
      pdf.ro = new ResizeObserver(() => buildPdfLayout()); // rebuilds only if the width changed
      pdf.ro.observe(scroller);
      buildPdfLayout();
    })
    .catch((err) => {
      console.error("pdf load:", err);
      notify("خطا در بارگذاری PDF");
    });
}

// where I am right now: live if I'm the operator, otherwise the last position I was given
function pdfCurrent() {
  return canOp ? { ...getPdfPos(), x: getPdfX() } : { ...pdf.pos, x: pdf.x };
}

function buildPdfLayout() {
  const scroller = pdf.scroller;
  if (!pdf.doc || !scroller) return;
  const base = scroller.clientWidth; // the "fit width" size
  if (!base) return;
  if (base === pdf.baseW && pdf.zoom === pdf.builtZoom && pdf.pages.length) return;

  const keep = pdfCurrent(); // survive a resize or a zoom change

  pdf.baseW = base;
  pdf.builtZoom = pdf.zoom;
  const W = Math.round(base * pdf.zoom); // page width at this zoom
  pdf.width = W;
  pdf.io?.disconnect();
  for (const r of pdf.rendered.values()) r.task?.cancel();
  pdf.rendered.clear();
  pdf.inner.replaceChildren();
  pdf.inner.style.width = `${W}px`;
  pdf.pages = [];
  pdf.layout = [];

  const gap = Math.max(4, Math.round(W * 0.01));
  let top = 0;
  pdf.sizes.forEach((s, i) => {
    const height = Math.round((s.h * W) / s.w);
    const el = document.createElement("div");
    el.dataset.index = i;
    el.style.cssText =
      `width:${W}px;height:${height}px;margin-bottom:${gap}px;` +
      "background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.5);";
    pdf.inner.appendChild(el);
    pdf.pages.push(el);
    pdf.layout.push({ top, height });
    top += height + gap;
  });

  // render pages near the viewport, free the ones far away
  pdf.io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const i = Number(e.target.dataset.index);
        if (e.isIntersecting) drawPdfPageAt(i);
        else releasePdfPage(i);
      }
    },
    { root: scroller, rootMargin: "100% 0px" },
  );
  pdf.pages.forEach((el) => pdf.io.observe(el));

  setPdfPos(keep, true);
}

async function drawPdfPageAt(i) {
  if (pdf.rendered.has(i) || !pdf.doc) return;
  const token = pdf.token;
  const entry = { task: null };
  pdf.rendered.set(i, entry);
  try {
    const page = await pdf.doc.getPage(i + 1);
    if (token !== pdf.token || pdf.rendered.get(i) !== entry) return;
    const base = page.getViewport({ scale: 1 });
    const dpr = Math.max(window.devicePixelRatio || 1, 2); // sharp text
    let scale = (pdf.width / base.width) * dpr;
    // at high zoom a page can get huge: cap the canvas at ~16 megapixels
    const px = base.width * base.height * scale * scale;
    if (px > 16e6) scale *= Math.sqrt(16e6 / px);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    canvas.style.cssText = "display:block;width:100%;height:100%;";
    entry.task = page.render({ canvasContext: canvas.getContext("2d"), viewport: vp });
    await entry.task.promise;
    if (pdf.rendered.get(i) !== entry) return;
    pdf.pages[i]?.replaceChildren(canvas);
  } catch (err) {
    if (err?.name !== "RenderingCancelledException") console.warn("pdf render:", err);
    if (pdf.rendered.get(i) === entry) pdf.rendered.delete(i);
  }
}

function releasePdfPage(i) {
  const r = pdf.rendered.get(i);
  if (!r) return;
  r.task?.cancel();
  pdf.rendered.delete(i);
  const c = pdf.pages[i]?.firstChild;
  if (c) c.width = c.height = 0; // give the memory back
  pdf.pages[i]?.replaceChildren();
}

// position = { page (1-based), off (0..1 inside that page) }, plus x (0..1 sideways)
function getPdfPos() {
  const s = pdf.scroller;
  if (!s || !pdf.layout.length) return pdf.pos;
  const y = s.scrollTop;
  let lo = 0,
    hi = pdf.layout.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pdf.layout[mid].top <= y) lo = mid;
    else hi = mid - 1;
  }
  const { top, height } = pdf.layout[lo];
  return { page: lo + 1, off: Math.min(1, Math.max(0, (y - top) / height)) };
}

function getPdfX() {
  const s = pdf.scroller;
  const max = s ? s.scrollWidth - s.clientWidth : 0;
  return max > 1 ? s.scrollLeft / max : pdf.x; // nothing to scroll sideways: keep the last value
}

// everything a participant needs to look at the same thing
function pdfState() {
  return { ...getPdfPos(), zoom: pdf.zoom, x: getPdfX() };
}

function setPdfPos(pos, silent = false) {
  if (!pos) return;
  pdf.pos = {
    page: Math.max(1, Math.floor(pos.page) || 1),
    off: Math.min(1, Math.max(0, pos.off || 0)),
  };
  if (typeof pos.x === "number") pdf.x = Math.min(1, Math.max(0, pos.x));
  const s = pdf.scroller;
  if (!s || !pdf.layout.length) return; // remembered; applied when the layout is built
  const i = Math.min(pdf.pos.page, pdf.layout.length) - 1;
  const { top, height } = pdf.layout[i];
  if (silent) {
    pdf.silent = true; // don't broadcast scrolls we caused ourselves
    requestAnimationFrame(() => (pdf.silent = false));
  }
  s.scrollTop = top + pdf.pos.off * height;
  const maxX = s.scrollWidth - s.clientWidth;
  s.scrollLeft = maxX > 0 ? pdf.x * maxX : 0;
  updatePdfLabel();
}

function goToPdfPage(n) {
  if (!pdf.layout.length) return;
  setPdfPos({ page: Math.min(Math.max(1, n), pdf.total), off: 0, x: getPdfX() });
}

function setPdfZoom(z, broadcast) {
  z = clampZoom(z);
  if (z === pdf.zoom) return;
  pdf.zoom = z;
  updatePdfLabel();
  buildPdfLayout(); // keeps page + offset, redraws at the new size
  if (broadcast && canOp && currentPresentation) {
    sendPresentSync({ id: currentPresentation.id, ...pdfState() });
  }
}

// operator: broadcast scroll position (throttled)
let pdfScrollTimer = null;
function onPdfScroll() {
  if (pdf.silent) return;
  pdf.pos = getPdfPos();
  pdf.x = getPdfX();
  updatePdfLabel();
  if (pdfScrollTimer) return;
  pdfScrollTimer = setTimeout(() => {
    pdfScrollTimer = null;
    if (!currentPresentation || !canOp) return;
    sendPresentSync({ id: currentPresentation.id, ...pdfState() });
  }, 80);
}

// operator: Ctrl + mouse wheel / trackpad pinch
let wheelTimer = null;
let wheelZoom = 0;
function onPdfWheel(e) {
  if (!e.ctrlKey) return;
  e.preventDefault(); // don't zoom the whole browser page
  wheelZoom = (wheelZoom || pdf.zoom) * (e.deltaY < 0 ? 1.1 : 1 / 1.1);
  clearTimeout(wheelTimer);
  wheelTimer = setTimeout(() => {
    setPdfZoom(wheelZoom, true);
    wheelZoom = 0;
  }, 80);
}

function buildPdfControls() {
  const bar = document.createElement("div");
  bar.style.cssText =
    "position:absolute;z-index:2;bottom:.75rem;left:50%;transform:translateX(-50%);" +
    "display:flex;align-items:center;justify-content:center;flex-wrap:wrap;" +
    "gap:.25rem .75rem;direction:ltr;padding:.25rem .75rem;max-width:calc(100% - 1rem);" +
    "border-radius:999px;background:rgba(0,0,0,.7);color:#fff;font-size:.875rem;";

  const mk = (text, label, fn) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.setAttribute("aria-label", label);
    b.style.cssText =
      "background:none;border:0;color:inherit;font-size:1.25rem;line-height:1;cursor:pointer;padding:0 .25rem;";
    b.addEventListener("click", fn);
    return b;
  };

  // ---- go to page: reads left-to-right as [current page] / total → "1 / 518" ----
  const pageBox = document.createElement("span");
  pageBox.dir = "ltr"; // explicit: RTL page context must never flip the order
  pageBox.style.cssText =
    "display:inline-flex;direction:ltr;align-items:center;gap:.35rem;";

  const input = document.createElement("input");
  input.type = "text"; // not "number": no spinners, no scroll-wheel accidents
  input.inputMode = "numeric";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.dir = "ltr";
  input.disabled = !pdf.total;
  input.value = String(pdf.pos.page || 1);
  input.title = "شماره صفحه — Enter برای رفتن (میان‌بر: G)";
  input.setAttribute("aria-label", "شماره صفحه");
  input.setAttribute("role", "spinbutton");
  input.setAttribute("aria-valuemin", "1");
  input.setAttribute("enterkeyhint", "go");
  input.style.cssText =
    "width:2.5ch;box-sizing:content-box;text-align:center;font-family:inherit;" +
    "font-size:16px;line-height:1.2;color:inherit;font-variant-numeric:tabular-nums;" + // 16px: no iOS focus zoom
    "background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.25);" +
    "border-radius:.4rem;padding:.1rem .2rem;outline:none;" +
    "transition:border-color .15s,box-shadow .15s;";
  pdf.pageInput = input;

  pdf.label = document.createElement("span"); // "/ total" — current page lives in the input
  pdf.label.dir = "ltr";
  pdf.label.style.cssText =
    "direction:ltr;opacity:.7;font-variant-numeric:tabular-nums;white-space:nowrap;";
  pageBox.append(input, pdf.label); // input FIRST, then "/ 518"

  // Persian / Arabic-Indic digits → Latin, so "۲۵" works like "25"
  const latinDigits = (s) =>
    String(s).replace(/[۰-۹٠-٩]/g, (d) => "۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(d) % 10);

  let flashTimer = null;
  const flash = (color) => {
    clearTimeout(flashTimer);
    input.style.borderColor = color;
    flashTimer = setTimeout(() => {
      flashTimer = null;
      input.style.borderColor =
        document.activeElement === input ? "#60a5fa" : "rgba(255,255,255,.25)";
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

  const syncInput = () => {
    input.value = String(pdf.pos.page || 1);
  };

  const jump = (page) => {
    // same path as the prev/next buttons: the scroll handler broadcasts
    // present-sync, so every participant lands on this page too
    if (pdf.layout.length) goToPdfPage(page);
    else {
      setPdfPos({ page, off: 0, x: pdf.x }); // remembered; applied when layout builds
      updatePdfLabel();
    }
    input.value = String(page);
  };

  const commit = () => {
    if (!pdf.total) return syncInput();
    const raw = latinDigits(input.value).replace(/\D/g, "");
    const n = parseInt(raw, 10);
    if (!raw || isNaN(n)) {
      syncInput();
      shake();
      flash("#f87171"); // invalid → back to the real page
      return;
    }
    const page = Math.min(Math.max(1, n), pdf.total);
    if (page !== n) {
      shake();
      flash("#fbbf24"); // clamped into range
    } else {
      flash("#34d399"); // jumped
    }
    jump(page);
  };

  const step = (d) => {
    const raw = latinDigits(input.value).replace(/\D/g, "");
    const cur = parseInt(raw, 10) || pdf.pos.page || 1;
    input.value = String(cur + d); // commit clamps at 1 and total
    commit();
  };

  let skipBlurCommit = false;
  input.addEventListener("input", () => {
    const clean = latinDigits(input.value).replace(/\D/g, "");
    if (clean !== input.value) input.value = clean; // digits only, live
  });
  input.addEventListener("focus", () => {
    input.style.borderColor = "#60a5fa";
    input.style.boxShadow = "0 0 0 2px rgba(96,165,250,.35)";
    input.select(); // type-to-replace
  });
  input.addEventListener("mouseup", (e) => e.preventDefault()); // keep select-all on click
  input.addEventListener("blur", () => {
    input.style.boxShadow = "none";
    if (!flashTimer) input.style.borderColor = "rgba(255,255,255,.25)";
    if (skipBlurCommit) {
      skipBlurCommit = false;
      syncInput();
    } else {
      commit(); // clicking away also goes to the typed page
    }
  });
  input.addEventListener("keydown", (e) => {
    e.stopPropagation(); // classroom shortcuts must not fire while typing
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
      skipBlurCommit = true;
      input.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      skipBlurCommit = true;
      input.blur(); // blur restores the real page number
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      step(1);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      step(-1);
    }
  });

  pdf.zoomLabel = mk("100%", "اندازه واقعی", () => setPdfZoom(1, true));
  pdf.zoomLabel.style.fontSize = ".8rem";
  pdf.zoomLabel.style.minWidth = "3rem";
  const sep = document.createElement("span");
  sep.textContent = "|";
  sep.style.opacity = ".4";

  bar.append(
    mk(">", "صفحه قبل", () => {
      const p = getPdfPos();
      goToPdfPage(p.off > 0.05 ? p.page : p.page - 1); // first back to the top of this page
    }),
    pageBox,
    mk("<", "صفحه بعد", () => goToPdfPage(getPdfPos().page + 1)),
    sep,
    mk("−", "کوچک‌نمایی", () => setPdfZoom(pdf.zoom / ZOOM_STEP, true)),
    pdf.zoomLabel,
    mk("+", "بزرگ‌نمایی", () => setPdfZoom(pdf.zoom * ZOOM_STEP, true)),
  );
  updatePdfLabel();
  return bar;
}

function updatePdfLabel() {
  // current page is the input's value; this span only adds "/ total" → "1 / 518"
  if (pdf.label) pdf.label.textContent = "/ " + (pdf.total || "…");
  if (pdf.pageInput) {
    pdf.pageInput.disabled = !pdf.total;
    pdf.pageInput.style.opacity = pdf.total ? "1" : ".45";
    pdf.pageInput.style.width = `${Math.max(2, String(pdf.total || 1).length) + 0.5}ch`;
    pdf.pageInput.setAttribute("aria-valuemax", String(pdf.total || 1));
    pdf.pageInput.setAttribute("aria-valuenow", String(pdf.pos.page || 1));
    if (document.activeElement !== pdf.pageInput) {
      pdf.pageInput.value = String(pdf.pos.page || 1);
    }
  }
  if (pdf.zoomLabel) pdf.zoomLabel.textContent = `${Math.round(pdf.zoom * 100)}%`;
}

// operator keyboard: ← → jump a page, + − zoom, 0 resets (up/down/space scroll natively)
document.addEventListener("keydown", (e) => {
  if (!canOp || currentPresentation?.type !== "pdf") return;
  if (e.target.closest?.("input, textarea, select")) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "ArrowRight") goToPdfPage(getPdfPos().page + 1);
  else if (e.key === "ArrowLeft") goToPdfPage(getPdfPos().page - 1);
  else if (e.key === "+" || e.key === "=") setPdfZoom(pdf.zoom * ZOOM_STEP, true);
  else if (e.key === "-") setPdfZoom(pdf.zoom / ZOOM_STEP, true);
  else if (e.key === "0") setPdfZoom(1, true);
});

// ---------- applying the operator's state (participants) ----------
function applyPresentSync(s) {
  if (!s) return;
  pendingSync = s; // also used if the file hasn't rendered yet
  if (!currentPresentation || s.id !== currentPresentation.id) return;

  if (currentPresentation.type === "pdf") {
    if (typeof s.zoom === "number" && clampZoom(s.zoom) !== pdf.zoom) {
      pdf.zoom = clampZoom(s.zoom);
      buildPdfLayout();
    }
    if (s.page) setPdfPos({ page: s.page, off: s.off, x: s.x }, true);
    updatePdfLabel();
    return;
  }

  const el = media.el;
  if (!el || el.readyState < 1) return; // loadedmetadata will re-apply
  if (Math.abs(el.currentTime - s.time) > (s.paused ? 0.25 : 1.5)) el.currentTime = s.time;
  if (s.paused && !el.paused) el.pause();
  else if (!s.paused && el.paused) el.play().catch(showTapToPlay);
}


// =======================
// Start / stop
// =======================
async function startPresentation(file) {
  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  const r = await fetch(`/r/${group}/files/${file.id}/present/`, {
    method: "POST",
    headers: { "X-CSRFToken": csrf },
  }).catch(() => null);

  if (!r || !r.ok) return notify("خطا در ارائه فایل");

  const data = await r.json();
  renderPresentation(data);

  const encoded = encodeURIComponent(
    JSON.stringify({ id: data.id, name: data.name, url: data.url, type: data.type }),
  );
  sc.chat("", "", `${CTRL}present:${encoded}`);
}

async function stopPresentation() {
  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  const r = await fetch(`/r/${group}/files/present/stop/`, {
    method: "POST",
    headers: { "X-CSRFToken": csrf },
  }).catch(() => null);

  if (!r || !r.ok) return notify("خطا در توقف ارائه");

  renderPresentation(null);
  sc.chat("", "", `${CTRL}present:stop`);
}

presentationStopBtn?.addEventListener("click", stopPresentation);

// ---- Restore on load (late joiners / refresh) ----
const currentPresentationEl = document.getElementById("current-presentation");
if (currentPresentationEl) {
  const initial = JSON.parse(currentPresentationEl.textContent);
  if (initial) renderPresentation(initial);
}
