// static/js/session.js

// read data that embeded to room.html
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
const handStates = new Map(); // userId -> { raised: boolean, time: number }
let myHandRaised = false;
const publicChatEl = document.getElementById("room-public-chat");
const hideUsersEl = document.getElementById("room-hide-users");
let publicChat = publicChatEl ? JSON.parse(publicChatEl.textContent) : false;
let hideUsers = hideUsersEl ? JSON.parse(hideUsersEl.textContent) : false;

// get document element list this $("element-id")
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

function exportUsersCSV() {
  if (!canOp) return;

  // CSV Header (with BOM \uFEFF for correct Persian/UTF-8 rendering in Excel)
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

    // Escape double quotes for CSV safety
    const safeName = `"${(u.username || "نامشخص").replace(/"/g, '""')}"`;
    const safeRole = `"${role}"`;
    const safeKey = `"${u.key || "-"}"`;

    rows.push([safeName, safeRole, safeKey]);
  }

  // Build CSV string with Windows line endings (\r\n) for Excel compatibility
  const csvContent = "\uFEFF" + rows.map((r) => r.join(",")).join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  const dateStr = new Date().toISOString().slice(0, 10);
  link.download = `users-${group}-${dateStr}.csv`;

  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);

  notify("فایل خروجی با موفقیت دانلود شد", "success");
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
  const hand = $("btn-hand");
  if (hand) hand.hidden = canPresent && !granted;
  if (!mic) stopMic();
  if (!cam) stopCamera();
  if (!screen) stopScreenShare();
}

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
    if (kind === "join") {
      sc.request({ "": ["audio", "video"], screenshare: ["audio", "video"] });
    }
    if (!roomTimerSynced) startOpTimer();
    if (canOp && opTimer.start) broadcastOpTimer();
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
  stopPrivateRecording().finally(() => setTimeout(() => location.reload(), 1500));
};

// refresh/close of the tab must not trigger anything
window.addEventListener("pagehide", () => {
  manualLeave = true;
});

// ====================================================
// Receiving streams (screen share, camera, microphone)
// ====================================================
const incomingAudio = new Set();
sc.ondownstream = function (stream) {
  stream.onclose = function () {
    incomingAudio.delete(stream);
    syncRecordingAudio();
    untrackUserMedia(stream);
    const tile = document.getElementById("t-" + stream.id);
    if (tile) tile.remove();
    else document.getElementById("v-" + stream.id)?.remove();
    promotedCams.delete(stream.id);
    updatePromotedCamsLayout();
    syncCams();
  };

  stream.ondowntrack = function () {
    incomingAudio.add(stream);
    syncRecordingAudio();
    trackUserMedia(stream);
    const isAudioOnly = stream.label === "microphone";
    const isCamera = stream.label === "camera";

    let el = document.getElementById("v-" + stream.id);
    if (!el) {
      if (isCamera) {
        // camera → wrap in a tile
        el = document.createElement("video");
        el.id = "v-" + stream.id;
        el.autoplay = true;
        el.playsInline = true;
        el.controls = false;
        el.muted = speakerMuted;

        const tile = createCamTile(stream.id, el);
        const target = promotedCams.has(stream.id) ? ensurePromotedCamsEl() : camsArea;
        target.appendChild(tile);
        syncCams();
        updatePromotedCamsLayout();
      } else {
        // audio or screen share
        el = document.createElement(isAudioOnly ? "audio" : "video");
        el.id = "v-" + stream.id;
        el.autoplay = true;
        if (!isAudioOnly) {
          el.playsInline = true;
          el.controls = true;
        }
        const target = isAudioOnly ? document.body : screenArea;
        target.appendChild(el);
        el.muted = speakerMuted;
        syncCams();
      }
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
  if (kind?.startsWith("present-")) {
    const u = users.get(id);
    // unknown sender = their user record hasn't arrived yet (join race) → accept
    if (u && !u.permissions.includes("op")) return;
    if (kind === "present-sync") applyPresentSync(value);
    else handlePresentMessage(kind, value);
    return;
  }
  if (!kind?.startsWith("whiteboard-")) return;
  const u = users.get(id);
  if (u && !u.permissions.includes("op") && !u.permissions.includes("present")) return;
  window.whiteboardRemote?.(kind, value, id);
};

// late joiners
sc.onuser = function (id, kind) {
  if (kind !== "add" || id === sc.id) return;
  window.whiteboardSendState?.(id);
  // someone joined (or I just refreshed): hand them every file I'm presenting
  if (canOp) {
    announceSlots(id);
    if (opTimer.start) sc.chat("", id, `${CTRL}optimer:${opTimer.start}`);
    for (const sid of promotedCams) {
      sc.chat("", id, `${CTRL}campromote:${sid}`);
    }
  }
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
// Hand Raise
// ==============================
const handBtn = $("btn-hand");

function syncHandBtn() {
  if (!handBtn) return;
  handBtn.classList.toggle("active", myHandRaised);
  handBtn.title = myHandRaised ? "پایین آوردن دست" : "بالا بردن دست";
  handBtn.setAttribute("aria-label", handBtn.title);
}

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
    const privateDisplay = privateRec?.display;
    if (privateDisplay && !confirm("صفحه‌ای که در حال ضبط است برای همه نمایش داده شود؟"))
      return false;
    media = await captureDisplay(privateDisplay);
    if (!joined || !canPresent || screenStream) {
      media.getTracks().forEach((t) => t.stop());
      return false;
    }
    up = sc.newUpStream();
    up.label = "screenshare";
    up.stream = media;
    media.getTracks().forEach((track) => {
      if (up.labels) up.labels[track.id] = track.kind;
      up.pc.addTrack(track, media);
    });
    up.onclose = () => {
      media.getTracks().forEach((t) => t.stop());
      if (screenStream !== up) return;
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
  if (screenStream)
    stopScreenShare(); // second click stops sharing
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
      if (up.labels) up.labels[track.id] = track.kind;
      up.pc.addTrack(track, media);
    });

    // Use the upstream id if available, otherwise fall back to a local id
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

    // Wrap the local preview in a tile, exactly like remote cams
    const preview = document.createElement("video");
    preview.id = "v-local-cam";
    preview.autoplay = true;
    preview.muted = true;
    preview.playsInline = true;
    preview.srcObject = media;

    const tile = createCamTile(streamId, preview);
    const target = promotedCams.has(streamId)
      ? ensurePromotedCamsEl()
      : document.querySelector(".room-cams");
    target.appendChild(tile);
    syncCams();
    updatePromotedCamsLayout();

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
  if (camStream)
    stopCamera(); // second click turns it off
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
      syncRecordingAudio();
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
// Leave button → dropdown menu
// ==============================
let openLeaveMenu = null;
const leaveBtn = $("room-menu");

function closeLeaveMenu() {
  if (!openLeaveMenu) return;
  openLeaveMenu.remove();
  openLeaveMenu = null;
  leaveBtn?.setAttribute("aria-expanded", "false");
}

async function doLeave() {
  manualLeave = true;
  clearShareIntent();
  window.whiteboardForget?.();
  window.xroomPresentForget?.();
  await stopPrivateRecording();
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
}

function openLeaveMenuFor(btn) {
  if (openLeaveMenu) return closeLeaveMenu();
  closeLeaveMenu();

  const menu = document.createElement("div");
  menu.className = "user-menu leave-menu";
  menu.setAttribute("role", "menu");

  // --- بستن کلاس (operator only) ---
  if (canOp) {
    const closeClassItem = document.createElement("div");
    closeClassItem.className = "user-menu-item";
    closeClassItem.setAttribute("role", "menuitem");
    closeClassItem.style.color = "var(--red-500)";
    closeClassItem.style.cursor = "pointer";

    const closeClassText = document.createElement("span");
    closeClassText.textContent = "بستن اتاق";
    closeClassItem.appendChild(closeClassText);

    closeClassItem.addEventListener("click", async (e) => {
      e.stopPropagation();
      closeLeaveMenu();
      if (!confirm("بعد از بستن اتاق تمامی پیام ها پاک می شوند آیا مطمئن هستید؟")) return;

      await stopPrivateRecording();
      try {
        const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
        const res = await fetch(`/r/${group}/close/`, {
          method: "POST",
          headers: { "X-CSRFToken": csrf },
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
      clearOpTimerStart();
      broadcastOpTimerStop();
      stopOpTimer();

      // 2. tell every participant to drop their presentations (broadcasts present-stop)
      removeAll(true);

      // 3. reset public chat for everyone (they still see the toggle in the titlebar)
      sc.chat("", "", `${CTRL}pubchat:0`);
      sc.chat("", "", `${CTRL}hideusers:0`);

      // 4. clean the operator's local whiteboard state
      //    (participants get cleared when they're kicked — their kicked handler
      //     already calls whiteboardForget(), stopScreenShare, stopCamera, stopMic)
      window.whiteboardForget?.();

      // 5. kick everyone else so they flush through /logout/
      for (const u of users.values()) {
        if (u.id !== sc.id) sendUserAction("kick", u.id);
      }

      // 6. give the kicks ~300ms to reach the server before we close our own socket
      await new Promise((r) => setTimeout(r, 300));
      doLeave();
    });
    menu.appendChild(closeClassItem);
  }

  // --- خروج (everyone) ---
  const logoutItem = document.createElement("div");
  logoutItem.className = "user-menu-item";
  logoutItem.setAttribute("role", "menuitem");
  logoutItem.style.cursor = "pointer";

  const logoutText = document.createElement("span");
  logoutText.textContent = "خروج";
  logoutItem.appendChild(logoutText);

  logoutItem.addEventListener("click", (e) => {
    e.stopPropagation();
    closeLeaveMenu();
    doLeave();
  });
  menu.appendChild(logoutItem);

  document.body.appendChild(menu);

  // Position under the button, flip when it would overflow the viewport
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

  openLeaveMenu = menu;
  btn.setAttribute("aria-expanded", "true");
}

if (leaveBtn) {
  leaveBtn.setAttribute("aria-haspopup", "menu");
  leaveBtn.setAttribute("aria-expanded", "false");
  leaveBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openLeaveMenuFor(e.currentTarget);
  });
}

document.addEventListener("click", (e) => {
  if (e.target.closest(".leave-menu")) return;
  if (e.target.closest("#room-menu")) return;
  closeLeaveMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openLeaveMenu) {
    closeLeaveMenu();
    leaveBtn?.focus();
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

// ==============================
// Who has a camera on / who is talking
// ==============================
const userMedia = new Map(); // userId -> { cams: Set<streamId>, mics: Map<streamId, stream> }
const speaking = new Set(); // userIds talking right now
const talkUntil = new Map(); // userId -> time until which the icon stays on
const SPEAK_HOLD_MS = 700; // keep the icon between words, no flicker
const SPEAK_ON = 0.04; // RMS needed to START speaking (~ -28 dBFS)
const SPEAK_OFF = 0.02; // RMS below which speech has ended (hysteresis)
const NOISE_CAP = 0.015; // ceiling for the adaptive noise floor

// one shared AudioContext; remote mics are tapped with analysers so talking is
// detected locally for everyone — no dependence on RTP audio-level headers.
let audioCtx = null;
let meter = null; // my own mic
const remoteMeters = new Map(); // streamId -> meter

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
  if (changed) renderUsers();
}
function untrackUserMedia(stream) {
  const uid = stream._ownerId ?? streamOwnerId(stream);
  const m = uid && userMedia.get(uid);
  if (!m) return;
  const hadCam = m.cams.delete(stream.id);
  const hadMic = m.mics.delete(stream.id);
  if (hadMic) dropRemoteMeter(stream.id);
  if (!m.cams.size && !m.mics.size) userMedia.delete(uid);
  if (hadMic && !m.mics.size) {
    speaking.delete(uid);
    talkUntil.delete(uid);
  }
  if (hadCam || hadMic) renderUsers();
}
function userHasCam(id) {
  return id === sc.id ? !!camStream : (userMedia.get(id)?.cams.size ?? 0) > 0;
}

// ---- voice gate: noise floor + hysteresis + onset debounce ----
function hasLiveAudio(ms) {
  return (ms?.getAudioTracks?.() || []).some((t) => t.readyState === "live" && t.enabled);
}
function rms(an, buf) {
  an.getByteTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) {
    const d = (v - 128) / 128;
    sum += d * d;
  }
  return Math.sqrt(sum / buf.length);
}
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
// someone else: analyser tapped on their incoming microphone stream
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
// me: analyser on my own microphone (never connected to the speakers)
function dropMeter() {
  try {
    meter?.src.disconnect();
  } catch {}
  meter = null;
}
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
function setSpeakingDom(uid, on) {
  const li = usersArea.querySelector(`.room-user[data-user-id="${CSS.escape(uid)}"]`);
  const icon = li?.querySelector(".room-user-mic");
  if (!icon) return;
  const idle = canOp && getGrants(uid).mic;
  icon.hidden = !on && !idle;
  icon.classList.toggle("is-live", on);
  icon.classList.toggle("is-idle", !on);
  icon.title = on ? "در حال صحبت" : "دسترسی میکروفون دارد";
  icon.setAttribute("aria-label", icon.title);
}
let lastSelfCam = false;
setInterval(() => {
  if (!joined) return;
  const now = performance.now();
  const selfCam = !!camStream; // my own camera has no incoming stream: watch the flag
  if (selfCam !== lastSelfCam) {
    lastSelfCam = selfCam;
    renderUsers();
  }
  for (const [uid, m] of userMedia) {
    let voice = false;
    for (const st of m.mics.values()) voice = remoteVoice(st) || voice;
    if (voice) talkUntil.set(uid, now + SPEAK_HOLD_MS);
  }
  if (sc.id && selfVoice()) talkUntil.set(sc.id, now + SPEAK_HOLD_MS);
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

function renderUsers() {
  const reopenId = openUserMenuBtn?.dataset.userId ?? null;
  let visible = [...users.values()];
  // hidden-users mode: non-operators see only themselves + operators
  if (hideUsers && !canOp) {
    visible = visible.filter((u) => u.id === sc.id || u.permissions.includes("op"));
  }
  const list = visible.sort((a, b) => {
    // 1) operators always on top, on both sides
    const aOp = a.permissions.includes("op");
    const bOp = b.permissions.includes("op");
    if (aOp !== bOp) return aOp ? -1 : 1;

    // 2) raised hands next, in the order they were raised
    const aHand = handStates.get(a.id);
    const bHand = handStates.get(b.id);
    if (aHand && bHand) return aHand.time - bHand.time;
    if (aHand) return -1;
    if (bHand) return 1;

    // 3) everyone else: entrance order (stable sort keeps Map order)
    return 0;
  });

  usersArea.querySelector(".room-users-count").textContent = `کاربران (${list.length})`;
  const ul = usersArea.querySelector(".room-users-list");
  ul.replaceChildren();

  for (const u of list) {
    const li = document.createElement("li");
    li.className = "room-user";
    li.dataset.userId = u.id;
    if (u.id === sc.id) li.classList.add("is-me");

    const userIcon = document.createElement("i");
    userIcon.className = "room-user-icon";
    userIcon.innerHTML = SVG_USER;
    li.appendChild(userIcon);

    if (u.permissions.includes("op")) userIcon.classList.add("is-op");
    if (u.permissions.includes("present")) userIcon.classList.add("is-presenter");
    if (isGuest(u)) userIcon.classList.add("is-guest");

    const name = document.createElement("span");
    name.className = "room-user-name";
    name.textContent = u.username || "—";
    li.appendChild(name);

    // mic / cam icon for users
    const g = getGrants(u.id);
    const camOn = userHasCam(u.id);
    const micOn = speaking.has(u.id);

    const camIcon = document.createElement("span");
    camIcon.className = "room-user-cam";
    camIcon.innerHTML = SVG_CAM;
    camIcon.hidden = !camOn && !(canOp && g.cam);
    camIcon.classList.toggle("is-live", camOn);
    camIcon.classList.toggle("is-idle", !camOn);
    camIcon.title = camOn ? "دوربین روشن است" : "دسترسی دوربین دارد";
    camIcon.setAttribute("aria-label", camIcon.title);
    li.appendChild(camIcon);

    const micIcon = document.createElement("span");
    micIcon.className = "room-user-mic";
    micIcon.innerHTML = SVG_MIC;
    micIcon.hidden = !micOn && !(canOp && g.mic);
    micIcon.classList.toggle("is-live", micOn);
    micIcon.classList.toggle("is-idle", !micOn);
    micIcon.title = micOn ? "در حال صحبت" : "دسترسی میکروفون دارد";
    micIcon.setAttribute("aria-label", micIcon.title);
    li.appendChild(micIcon);

    // Show hand icon if raised
    if (handStates.get(u.id)?.raised) {
      const handIcon = document.createElement("span");
      handIcon.className = "hand-raised-icon";
      handIcon.textContent = "✋";
      handIcon.setAttribute("aria-label", "دست بالا");
      li.appendChild(handIcon);
    }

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

  if (typeof setRecording === "function") {
    setRecording(isRecordingNow());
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
  if (!cb.dataset.action || !cb.dataset.userId) return; // settings checkbox, not a grant toggle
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

function parseUser(raw = "") {
  const m = raw.match(/^(.*)#([mg][0-9a-f]+)$/);
  return m ? { name: m[1], key: m[2] } : { name: raw, key: "" }; // "RECORDING" has no key
}

function isGuest(user) {
  return !!user?.key && user.key[0] === "g";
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
    clearOpTimerStart(); // ← NEW
    stopOpTimer();
    clearShareIntent();
    window.whiteboardForget?.();
    stopScreenShare();
    stopCamera();
    stopMic();
    window.location.href = `/r/${group}/logout/`; // flush → login page
  }
  if (m.type === "joined" && (m.kind === "join" || m.kind === "change")) {
    canOp = (m.permissions || []).includes("op");
    canPresent = (m.permissions || []).includes("present");
    document.body.classList.toggle("can-op", canOp);
    if (canOp) startOpTimer();
    else stopOpTimer();
    applyTools();
    syncPresentationStopButton();
    renderUsers();
    // Hide button if room doesn't allow recording OR user lacks Galene permissions
    recBtn.hidden = !allowRecording || !canOp;
    restoreAfterRefresh();
  }
  if (m.type !== "user") return;
  if (m.kind === "delete") {
    users.delete(m.id);
    handStates.delete(m.id); // they left → forget their raised hand
    window.whiteboardOwnerLeft?.(m.id);
  } else {
    const p = parseUser(m.username || "");
    users.set(m.id, { id: m.id, username: p.name, key: p.key, permissions: m.permissions || [] });
    // an operator (re)joined and missed my earlier raise → tell them again
    if (myHandRaised && m.id !== sc.id) {
      const myTime = handStates.get(sc.id)?.time || Date.now();
      sc.chat("", m.id, `${CTRL}hand:1:${myTime}`);
    }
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
    const payload = m.value.slice(CTRL.length);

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

    // everything below must come from an operator
    const from = users.get(m.source);
    if (!from || !from.permissions.includes("op")) return;

    if (payload.startsWith("grant:")) {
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
  const chatTypeTextEl = document.getElementById("chat-type-text");
  if (chatTypeTextEl) {
    chatTypeTextEl.textContent = publicChat ? "(عمومی)" : "(خصوصی)";
  }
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

function isSharedFile(id) {
  return typeof slots !== "undefined" && slots.has(id);
}

// =====================================
// Private display recording + one stable audio mix
// =====================================
let recStartedAt = null;
let recTimerInterval = null;
const recBtn = $("btn-record");
let privateRec = null;

function syncRecordingAudio() {
  const r = privateRec;
  if (!r?.mix || r.stopping) return;
  const tracks = new Set();
  for (const up of [micStream, ...incomingAudio]) {
    for (const t of up?.stream?.getAudioTracks() || []) {
      if (t.readyState === "live") tracks.add(t);
    }
  }
  for (const [t, source] of r.sources) {
    if (!tracks.has(t)) {
      source.disconnect();
      r.sources.delete(t);
    }
  }
  for (const t of tracks) {
    if (r.sources.has(t)) continue;
    const source = r.ctx.createMediaStreamSource(new MediaStream([t]));
    source.connect(r.mix);
    r.sources.set(t, source);
  }
}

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
          permanent: res.status < 500,
        });
      }
      return result;
    } catch (err) {
      if (err.permanent || attempt >= 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

// Timeslices from one MediaRecorder form ONE WebM byte stream, not standalone files.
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
      stopPrivateRecording();
    });
  if (r.pending > 64000000) {
    notify("سرعت ارسال پایین است؛ ضبط متوقف شد", "warn");
    stopPrivateRecording();
  }
}

// Developer tuning: capture targets and encoder bitrates for all recordings.
const RECORDING_SETTINGS = Object.freeze({
  width: 1920,
  height: 1080,
  fps: 15,
  video: 3_500_000,
  audio: 64000,
});

function recordingLimits(profile, strict = true) {
  const limit = (n) => (strict ? { ideal: n, max: n } : { ideal: n });
  return {
    width: limit(profile.width),
    height: limit(profile.height),
    frameRate: limit(profile.fps),
  };
}

async function configureRecordingVideo(track, profile) {
  const limits = recordingLimits(profile);
  // Apply to this consumer only. Some browsers reject mandatory display limits.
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
  if ("contentHint" in track) track.contentHint = "detail";
  const { width, height, frameRate } = track.getSettings();
  console.info("Recording capture", { width, height, frameRate });
  if (width > profile.width || height > profile.height || frameRate > profile.fps + 0.1) {
    notify("مرورگر محدودیت کیفیت ضبط را کامل اعمال نکرد؛ مصرف منابع ممکن است بیشتر شود", "warn");
  }
}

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
      if (result.session_id !== id) return;
      if (result.saved) return notify("فایل ضبط آماده شد", "ok");
      if (result.state === "failed") return notify("پردازش فایل ضبط ناموفق بود", "error");
    } catch (_) {
      return;
    }
  }
}

async function startPrivateRecording() {
  if (privateRec) return;
  const r = (privateRec = { sources: new Map(), count: 0, pending: 0, upload: Promise.resolve() });
  recBtn.disabled = true;
  try {
    const mimeType = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus"].find((type) =>
      window.MediaRecorder?.isTypeSupported(type),
    );
    if (!mimeType) throw new Error("مرورگر از ضبط WebM پشتیبانی نمی‌کند");
    r.ctx = new AudioContext();
    const resumed = r.ctx.resume();
    const profile = RECORDING_SETTINGS;
    r.display = await captureDisplay(screenStream?.stream, profile);
    await resumed;
    if (!joined || manualLeave || r.cancelled) throw new Error("ضبط لغو شد");
    const video = r.display.getVideoTracks()[0];
    r.mix = r.ctx.createMediaStreamDestination();
    // Keep audio timestamps running even while all microphones are off.
    const silence = r.ctx.createConstantSource();
    silence.offset.value = 0;
    silence.connect(r.mix);
    silence.start();
    syncRecordingAudio();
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
    const session = await recordingPost("session", { token: crypto.randomUUID() });
    r.id = session.session_id;
    if (!joined || !canOp || r.cancelled || video.readyState !== "live")
      throw new Error("ضبط لغو شد");
    video.onended = () => stopPrivateRecording();
    recorder.start(2000);
    r.started = true;
    r.timer = setInterval(syncRecordingAudio, 5000); // fallback for missed track events
    setRecording(true);
    recBtn.disabled = false;
    notify("ضبط شروع شد", "info");
  } catch (err) {
    if (err.name !== "NotAllowedError") notify(err.message || "شروع ضبط ناموفق بود", "error");
    r.startFailed = true;
    await stopPrivateRecording();
  }
}

async function stopPrivateRecording() {
  const r = privateRec;
  if (!r) return;
  if (r.stopping) return r.stopping;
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

      if (r.started) await r.done;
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

window.addEventListener("beforeunload", (e) => {
  if (privateRec) {
    e.preventDefault();
    e.returnValue = true;
  }
});

// --- Blink animation ---
(function ensureRecBlinkStyle() {
  if (document.getElementById("rec-blink-style")) return;
  const s = document.createElement("style");
  s.id = "rec-blink-style";
  s.textContent = `
    @keyframes xroom-rec-blink { 0%,100% { opacity:1 } 50% { opacity:.35 } }
    #btn-record.active { animation: xroom-rec-blink 1s ease-in-out infinite; }
  `;
  document.head.appendChild(s);
})();

// --- Timer element ---
let recTimerEl = null;
function ensureRecTimerEl() {
  if (recTimerEl && recTimerEl.isConnected) return recTimerEl;
  if (!recTimerEl) {
    recTimerEl = document.createElement("span");
    recTimerEl.id = "rec-timer";
    recTimerEl.style.cssText =
      "display:none;align-items:center;gap:6px;padding:4px 10px;" +
      "border-radius:6px;background:rgba(220,38,38,.15);color:#dc2626;" +
      "font-family:monospace;font-size:.85rem;font-weight:700;" +
      "margin-inline-start:8px;white-space:nowrap;direction:ltr;";
    recTimerEl.textContent = "00:00:00";
  }
  const btn = document.getElementById("btn-record") || recBtn;
  if (btn && btn.parentNode) btn.parentNode.insertBefore(recTimerEl, btn.nextSibling);
  return recTimerEl;
}

function fmtElapsed(ms) {
  const t = Math.floor(ms / 1000);
  const h = String(Math.floor(t / 3600)).padStart(2, "0");
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, "0");
  const s = String(t % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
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
  if (recTimerEl) recTimerEl.style.display = "none";
}

function isRecordingNow() {
  return !!privateRec?.started && !privateRec.stopping;
}

function setRecording(on) {
  const btn = document.getElementById("btn-record") || recBtn;
  btn.classList.toggle("active", on);
  btn.title = on ? "توقف ضبط" : "ضبط کلاس";
  btn.setAttribute("aria-label", btn.title);

  if (on) {
    const el = ensureRecTimerEl();
    el.hidden = false;
    el.style.display = "inline-flex";
    if (!recStartedAt) recStartedAt = Date.now();
    updateRecTimer();
    startRecTimer();
  } else {
    stopRecTimer();
    if (recTimerEl) {
      recTimerEl.style.display = "none";
      recTimerEl.hidden = true;
    }
    recStartedAt = null;
  }
}

// Wire the button + set initial state
recBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  openRecordMenuFor(recBtn);
});
setRecording(isRecordingNow());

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
    previewBtn.title = "پیش‌نمایش";
    previewBtn.setAttribute("aria-label", "پیش‌نمایش");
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
    presentBtn.title = shared ? "در حال ارائه — نمایش" : "ارائه به همه";
    presentBtn.setAttribute("aria-label", presentBtn.title);
    presentBtn.innerHTML = ICON_PRESENT;
    if (shared) {
      presentBtn.style.color = "#10b981";
      presentBtn.style.background = "rgba(16,185,129,.12)";
    }
    presentBtn.addEventListener("click", () => {
      startPresentation(f);
      closeModal(filesModal);
    });
    actions.appendChild(presentBtn);
    // Delete → only this file's item goes away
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
      if (isSharedFile(f.id)) removeFile(f.id, { skipBackend: !!data.was_presenting });
      notify("فایل حذف شد");
      row.remove();
      if (!filesListEl.children.length) filesEmptyEl.hidden = false;
    });
    actions.appendChild(deleteBtn);

    row.appendChild(actions);
    filesListEl.appendChild(row);
  }
}

// =============================
// Recordings: menu + list modal
// =============================
let openRecordMenu = null;
let openRecordMenuBtn = null;

function closeRecordMenu() {
  if (!openRecordMenu) return;
  openRecordMenu.remove();
  openRecordMenu = null;
  if (openRecordMenuBtn) {
    openRecordMenuBtn.setAttribute("aria-expanded", "false");
    openRecordMenuBtn = null;
  }
}

async function openRecordMenuFor(btn) {
  if (openRecordMenuBtn === btn) return closeRecordMenu();
  closeRecordMenu();

  const menu = document.createElement("div");
  menu.className = "user-menu record-menu";
  menu.setAttribute("role", "menu");

  const listItem = document.createElement("div");
  listItem.className = "user-menu-item";
  listItem.setAttribute("role", "menuitem");
  listItem.style.cursor = "pointer";
  listItem.textContent = "لیست ویدیوهای ضبط شده";
  listItem.addEventListener("click", (e) => {
    e.stopPropagation();
    closeRecordMenu();
    openModal(recordingsModal);
    loadRecordings();
  });
  menu.appendChild(listItem);

  const recordingNow = isRecordingNow();
  const recItem = document.createElement("div");
  recItem.className = "user-menu-item";
  recItem.setAttribute("role", "menuitem");
  recItem.style.cursor = "pointer";
  recItem.textContent = recordingNow ? "توقف ضبط" : "شروع ضبط کلاس";
  if (recordingNow) recItem.style.color = "var(--red-500)";
  recItem.addEventListener("click", async (e) => {
    e.stopPropagation();
    closeRecordMenu();
    if (privateRec) await stopPrivateRecording();
    else if (joined && canOp && allowRecording) await startPrivateRecording();
    else notify("اجازه ضبط ندارید");
  });
  menu.appendChild(recItem);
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

  openRecordMenu = menu;
  openRecordMenuBtn = btn;
  btn.setAttribute("aria-expanded", "true");
}

document.addEventListener("click", (e) => {
  if (e.target.closest(".record-menu")) return;
  if (e.target.closest("#btn-record")) return;
  closeRecordMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openRecordMenu) {
    const btn = openRecordMenuBtn;
    closeRecordMenu();
    btn?.focus();
  }
});

// ---- recordings list modal ----
const recordingsModal = document.getElementById("recordings-modal");
const recordingsListEl = document.getElementById("recordings-list");
const recordingsEmptyEl = document.getElementById("recordings-empty");

if (recordingsModal) {
  recordingsModal
    .querySelectorAll("[data-close]")
    .forEach((btn) => btn.addEventListener("click", () => closeModal(recordingsModal)));
  recordingsModal.addEventListener("click", (e) => {
    if (e.target === recordingsModal) closeModal(recordingsModal);
  });
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && recordingsModal && !recordingsModal.hidden)
    closeModal(recordingsModal);
});

const ICON_DOWNLOAD =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5"/><path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708z"/></svg>';
const ICON_PLAY =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="m11.596 8.697-6.363 3.692c-.54.313-1.233-.066-1.233-.697V4.308c0-.63.692-1.01 1.233-.696l6.363 3.692a.802.802 0 0 1 0 1.393"/></svg>';
const ICON_LINK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M4.715 6.542 3.343 7.914a3 3 0 1 0 4.243 4.243l1.828-1.829A3 3 0 0 0 8.586 5.5L8 6.086a1 1 0 0 0-.154.199 2 2 0 0 1 .861 3.337L6.88 11.45a2 2 0 1 1-2.83-2.83l.793-.792a4 4 0 0 1-.128-1.287z"/><path d="M6.586 4.672A3 3 0 0 0 7.414 9.5l.775-.776a2 2 0 0 1-.896-3.346L9.12 3.55a2 2 0 1 1 2.83 2.83l-.793.792c.112.42.155.855.128 1.287l1.372-1.372a3 3 0 1 0-4.243-4.243z"/></svg>';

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

  for (const rec of recs) {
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
    playBtn.title = "پخش";
    playBtn.setAttribute("aria-label", "پخش");
    playBtn.innerHTML = ICON_PLAY;
    playBtn.addEventListener("click", () => {
      window.open(rec.url, "_blank", "noopener,noreferrer");
    });
    actions.appendChild(playBtn);

    // Download
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "file-action-btn";
    dlBtn.title = "دانلود";
    dlBtn.setAttribute("aria-label", "دانلود");
    dlBtn.innerHTML = ICON_DOWNLOAD;
    dlBtn.addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = rec.url;
      a.download = rec.name || "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    actions.appendChild(dlBtn);

    // Copy link → paste it in chat to share with participants
    const linkBtn = document.createElement("button");
    linkBtn.type = "button";
    linkBtn.className = "file-action-btn";
    linkBtn.title = "کپی لینک دانلود";
    linkBtn.setAttribute("aria-label", "کپی لینک دانلود");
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
    delBtn.title = "حذف";
    delBtn.setAttribute("aria-label", "حذف");
    delBtn.innerHTML = ICON_DELETE;
    delBtn.addEventListener("click", async () => {
      if (!confirm(`آیا از حذف «${rec.name}» اطمینان دارید؟`)) return;
      const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
      const r = await fetch(`/r/${group}/recording/${rec.id}/delete/`, {
        method: "POST",
        headers: { "X-CSRFToken": csrf },
      }).catch(() => null);
      if (!r || !r.ok) return notify("خطا در حذف ویدیو");
      notify("ویدیو حذف شد");
      row.remove();
      if (!recordingsListEl.children.length) recordingsEmptyEl.hidden = false;
    });
    actions.appendChild(delBtn);

    row.appendChild(actions);
    recordingsListEl.appendChild(row);
  }
}

document.querySelector(".files-menu")?.remove?.(); // no-op safeguard

// =============================
// Presentation — one .room-share item per file
// the existing flex layout places them: row on desktop, column on mobile
// =============================
const shareArea = document.querySelector(".room-share");
const slotTemplate = document.getElementById("presentation-overlay");
if (slotTemplate) {
  slotTemplate.hidden = true;
  slotTemplate.style.display = "none"; // .presentation-overlay sets display:flex, which beats [hidden]
}
const PDFJS_BASE = window.PDFJS_BASE || "/static/vendor/pdfjs/";
const PRESENT_KEY = `xroom:present:${group}`;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 1.25;
const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(z) || 1));

const slots = new Map(); // file id -> { file, el, content, stop, viewer }
let activeId = null; // last item the operator touched → keyboard target
let renderedAsOp = null;
let anchorId = null; // the file the backend remembers, bootstraps a fresh join
let orderIds = null; // viewer: the order the operator announced
let saveTimer = null;

const csrf = () => document.cookie.match(/csrftoken=([^;]+)/)?.[1];
async function postJSON(url) {
  const r = await fetch(url, { method: "POST", headers: { "X-CSRFToken": csrf() } }).catch(
    () => null,
  );
  return r && r.ok ? await r.json().catch(() => ({})) : null;
}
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
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persistPresent, 500);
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
window.xroomPresentForget = forgetPresent;

// ---- transport ----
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
function broadcastSlot(s) {
  if (!canOp || !s) return;
  const v = slotView(s);
  if (!v) return;
  sendPresentSync({ id: s.file.id, ...v });
  s.file.view = v;
  savePresentSoon();
}
function announceSlots(dest = "") {
  if (!canOp || !slots.size) return;
  sendPresentMsg("present-set", { ids: [...slots.keys()] }, dest);
  for (const s of slots.values()) {
    const v = slotView(s);
    sendPresentMsg("present-add", { ...s.file, view: v }, dest);
    if (v) sendPresentSync({ id: s.file.id, ...v }, dest);
  }
}

// ---- one item in .room-share, cloned from the markup you already have ----
function makeSlotEl() {
  let el;
  if (slotTemplate) {
    el = slotTemplate.cloneNode(true);
    el.removeAttribute("id");
    el.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
  } else {
    el = document.createElement("div");
    el.className = "presentation-overlay";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "presentation-stop button";
    b.textContent = "توقف ارائه";
    const c = document.createElement("div");
    c.className = "presentation-content";
    el.append(b, c);
  }
  el.hidden = false;
  // same look as before; the flex sizing comes from `.room-share > *`
  el.style.cssText +=
    "position:relative;display:flex;align-items:center;justify-content:center;" +
    "overflow:hidden;background:rgba(0,0,0,.94);order:10;";
  let content = el.querySelector(".presentation-content");
  if (!content) {
    content = document.createElement("div");
    content.className = "presentation-content";
    el.appendChild(content);
  }
  content.style.cssText +=
    "position:relative;width:100%;height:100%;display:flex;align-items:center;" +
    "justify-content:center;overflow:hidden;";
  let stop = el.querySelector(".presentation-stop");
  if (!stop) {
    stop = document.createElement("button");
    stop.type = "button";
    stop.className = "presentation-stop button";
    stop.textContent = "توقف ارائه";
    el.appendChild(stop);
  }
  return el;
}
function applySlotRole(s) {
  if (s.stop) {
    s.stop.hidden = !canOp;
    s.stop.style.display = canOp ? "" : "none"; // .button sets display, which beats [hidden]
    s.stop.title = "توقف این ارائه";
    s.stop.setAttribute("aria-label", "توقف این ارائه");
  }
  s.content.classList.toggle("viewer", !canOp);
  s.content.style.pointerEvents = canOp ? "" : "none"; // viewers: look, don't touch
  s.content.style.userSelect = canOp ? "" : "none";
}
function applyOrder() {
  if (!orderIds) return;
  for (const id of orderIds) {
    const s = slots.get(id);
    if (s) shareArea.appendChild(s.el);
  }
}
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
    viewer: null,
  };
  s.stop.addEventListener("click", () => removeFile(s.file.id));
  el.addEventListener("pointerdown", () => (activeId = s.file.id));
  el.addEventListener("focusin", () => (activeId = s.file.id));
  shareArea.appendChild(el);
  slots.set(s.file.id, s);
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
function destroySlot(s) {
  s.viewer?.destroy?.();
  s.el.remove();
  slots.delete(s.file.id);
}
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
function removeAll(broadcast) {
  for (const s of [...slots.values()]) destroySlot(s);
  activeId = null;
  anchorId = null;
  if (canOp) {
    forgetPresent();
    if (broadcast) sendPresentMsg("present-stop", true);
  }
}
// called from the joined handlers: permissions arrive after the first render
function syncPresentationStopButton() {
  const flip = renderedAsOp !== null && renderedAsOp !== canOp;
  renderedAsOp = canOp;
  if (flip) {
    const files = [...slots.values()].map((s) => ({ ...s.file, view: slotView(s) }));
    for (const s of [...slots.values()]) destroySlot(s);
    for (const f of files) addFile(f, { broadcast: false, view: f.view });
  } else for (const s of slots.values()) applySlotRole(s);
}
async function startPresentation(file) {
  const s = slots.get(file.id);
  if (s) {
    s.el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    notify("این فایل در حال ارائه است", "info");
    return;
  }
  const data = await postJSON(`/r/${group}/files/${file.id}/present/`);
  if (!data) return notify("خطا در ارائه فایل");
  anchorId = data.id; // backend anchor = newest; the set itself lives with the operator
  addFile(data, { broadcast: true });
}

// ---- viewer side ----
function handlePresentMessage(kind, v) {
  if (canOp) return; // my own stage is authoritative
  if (kind === "present-set") {
    orderIds = v?.ids || [];
    for (const [id, s] of [...slots]) if (!orderIds.includes(id)) destroySlot(s);
    applyOrder();
  } else if (kind === "present-add" && v?.id != null) {
    const s = slots.get(v.id);
    if (s) {
      if (v.view) s.viewer?.applySync?.({ id: v.id, ...v.view });
    } else addFile(v, { broadcast: false, view: v.view });
    applyOrder();
  } else if (kind === "present-remove" && v?.id != null) {
    removeFile(v.id, { broadcast: false, skipBackend: true });
  } else if (kind === "present-stop") {
    removeAll(false);
  }
}
function applyPresentSync(s) {
  if (s) slots.get(s.id)?.viewer?.applySync?.(s);
}
// legacy single-file entry points (chat control channel)
function renderPresentation(file) {
  if (file) addFile(file, { broadcast: false });
  else removeAll(false);
}
function currentPresentState() {
  const s = [...slots.values()][0];
  const v = s && slotView(s);
  return v ? { id: s.file.id, ...v } : null;
}

// ---------- image ----------
function createImageViewer(s) {
  const el = document.createElement("img");
  el.src = s.file.url;
  el.alt = s.file.name || "";
  el.draggable = false;
  el.style.cssText = "max-width:100%;max-height:100%;object-fit:contain;";
  s.content.appendChild(el);
  return { kind: "image", state: () => null, applySync() {}, destroy() {} };
}

// ---------- video / audio ----------
function createMediaViewer(s) {
  const initial = s.file.view;
  const el = document.createElement(s.file.type);
  el.src = s.file.url;
  el.preload = "auto";
  el.playsInline = true;
  if (s.file.type === "video")
    el.style.cssText = "max-width:100%;max-height:100%;object-fit:contain;background:#000;";
  else el.style.width = "min(500px, 85%)";
  let hb = null;
  let pending = initial || null;
  const send = () => broadcastSlot(s);
  const tap = () => {
    if (s.content.querySelector(".tap-to-play")) return;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tap-to-play button button-primary";
    b.textContent = "برای پخش کلیک کنید";
    b.style.cssText =
      "position:absolute;bottom:1rem;left:50%;transform:translateX(-50%);z-index:5;pointer-events:auto;";
    b.addEventListener("click", () => {
      b.remove();
      if (pending) applySync(pending);
    });
    s.content.appendChild(b);
  };
  function applySync(v) {
    pending = v;
    if (el.readyState < 1) return; // loadedmetadata re-applies
    if (Math.abs(el.currentTime - v.time) > (v.paused ? 0.25 : 1.5)) el.currentTime = v.time;
    if (v.paused && !el.paused) el.pause();
    else if (!v.paused && el.paused) el.play().catch(tap);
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
        el.load();
      } catch {}
    },
  };
}

// ---------- PDF: one engine per shared file ----------
function createPdfViewer(s) {
  if (typeof pdfjsLib === "undefined") {
    console.error("PDF.js not loaded");
    notify("PDF.js بارگذاری نشده است");
    return { kind: "pdf", state: () => null, applySync() {}, destroy() {} };
  }
  const initial = s.file.view;
  const p = {
    doc: null,
    total: 0,
    sizes: [],
    layout: [],
    pages: [],
    rendered: new Map(),
    scroller: null,
    inner: null,
    label: null,
    pageInput: null,
    io: null,
    ro: null,
    width: 0,
    silent: false,
    pos: { page: 1, off: 0 },
    token: 0,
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
  const scroller = document.createElement("div");
  // ltr on purpose: RTL scrollLeft is negative and would break the horizontal sync
  scroller.style.cssText =
    "position:absolute;inset:0;direction:ltr;scrollbar-gutter:stable;outline:none;" +
    `overflow-x:${canOp ? "auto" : "hidden"};overflow-y:${canOp ? "auto" : "hidden"};`;
  if (canOp) scroller.tabIndex = 0;
  const inner = document.createElement("div");
  inner.style.margin = "0 auto";
  scroller.appendChild(inner);
  s.content.appendChild(scroller);
  p.scroller = scroller;
  p.inner = inner;
  let scrollTimer = null;
  let wheelTimer = null;
  let wheelZoom = 0;
  if (canOp) {
    s.content.appendChild(buildControls());
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("wheel", onWheel, { passive: false });
  }
  const token = ++p.token;
  pdfjsLib
    .getDocument({
      url: s.file.url,
      cMapUrl: PDFJS_BASE + "cmaps/",
      cMapPacked: true,
      standardFontDataUrl: PDFJS_BASE + "standard_fonts/",
    })
    .promise.then(async (doc) => {
      const sizes = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) =>
          doc.getPage(i + 1).then((pg) => {
            const v = pg.getViewport({ scale: 1 });
            return { w: v.width, h: v.height };
          }),
        ),
      );
      if (token !== p.token) return doc.destroy();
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

  function current() {
    return canOp ? { ...getPos(), x: getX() } : { ...p.pos, x: p.x };
  }
  function buildLayout() {
    if (!p.doc || !p.scroller) return;
    const base = p.scroller.clientWidth;
    if (!base) return;
    if (base === p.baseW && p.zoom === p.builtZoom && p.pages.length) return;
    const keep = current();
    p.baseW = base;
    p.builtZoom = p.zoom;
    const W = Math.round(base * p.zoom);
    p.width = W;
    p.io?.disconnect();
    for (const r of p.rendered.values()) r.task?.cancel();
    p.rendered.clear();
    p.inner.replaceChildren();
    p.inner.style.width = `${W}px`;
    p.pages = [];
    p.layout = [];
    const gap = Math.max(4, Math.round(W * 0.01));
    let top = 0;
    p.sizes.forEach((sz, i) => {
      const height = Math.round((sz.h * W) / sz.w);
      const el = document.createElement("div");
      el.dataset.index = i;
      el.style.cssText =
        `width:${W}px;height:${height}px;margin-bottom:${gap}px;` +
        "background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.5);";
      p.inner.appendChild(el);
      p.pages.push(el);
      p.layout.push({ top, height });
      top += height + gap;
    });
    p.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const i = Number(e.target.dataset.index);
          if (e.isIntersecting) drawPageAt(i);
          else releasePage(i);
        }
      },
      { root: p.scroller, rootMargin: "100% 0px" },
    );
    p.pages.forEach((el) => p.io.observe(el));
    setPos(keep, true);
  }
  async function drawPageAt(i) {
    if (p.rendered.has(i) || !p.doc) return;
    const tk = p.token;
    const entry = { task: null };
    p.rendered.set(i, entry);
    try {
      const page = await p.doc.getPage(i + 1);
      if (tk !== p.token || p.rendered.get(i) !== entry) return;
      const base = page.getViewport({ scale: 1 });
      const dpr = Math.max(window.devicePixelRatio || 1, 2);
      let scale = (p.width / base.width) * dpr;
      const px = base.width * base.height * scale * scale;
      if (px > 16e6) scale *= Math.sqrt(16e6 / px);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      canvas.style.cssText = "display:block;width:100%;height:100%;";
      entry.task = page.render({ canvasContext: canvas.getContext("2d"), viewport: vp });
      await entry.task.promise;
      if (p.rendered.get(i) !== entry) return;
      p.pages[i]?.replaceChildren(canvas);
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") console.warn("pdf render:", err);
      if (p.rendered.get(i) === entry) p.rendered.delete(i);
    }
  }
  function releasePage(i) {
    const r = p.rendered.get(i);
    if (!r) return;
    r.task?.cancel();
    p.rendered.delete(i);
    const c = p.pages[i]?.firstChild;
    if (c) c.width = c.height = 0;
    p.pages[i]?.replaceChildren();
  }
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
  function getX() {
    const sc = p.scroller;
    const max = sc ? sc.scrollWidth - sc.clientWidth : 0;
    return max > 1 ? sc.scrollLeft / max : p.x;
  }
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
  function onScroll() {
    if (p.silent) return;
    p.pos = getPos();
    p.x = getX();
    updateLabel();
    if (scrollTimer) return;
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      broadcastSlot(s);
    }, 80);
  }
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
  function buildControls() {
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
      b.title = label;
      b.style.cssText =
        "background:none;border:0;color:inherit;font-size:1.25rem;line-height:1;cursor:pointer;padding:0 .25rem;";
      b.addEventListener("click", fn);
      return b;
    };
    // reads left-to-right as [current page] / total → "1 / 518"
    const pageBox = document.createElement("span");
    pageBox.dir = "ltr";
    pageBox.style.cssText = "display:inline-flex;direction:ltr;align-items:center;gap:.35rem;";
    const input = document.createElement("input");
    input.type = "text";
    input.inputMode = "numeric";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.dir = "ltr";
    input.disabled = !p.total;
    input.value = String(p.pos.page || 1);
    input.title = "شماره صفحه — Enter برای رفتن (میان‌بر: G)";
    input.setAttribute("aria-label", "شماره صفحه");
    input.setAttribute("role", "spinbutton");
    input.setAttribute("aria-valuemin", "1");
    input.setAttribute("enterkeyhint", "go");
    input.style.cssText =
      "width:2.5ch;box-sizing:content-box;text-align:center;font-family:inherit;" +
      "font-size:16px;line-height:1.2;color:inherit;font-variant-numeric:tabular-nums;" +
      "background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.25);" +
      "border-radius:.4rem;padding:.1rem .2rem;outline:none;" +
      "transition:border-color .15s,box-shadow .15s;";
    p.pageInput = input;
    p.label = document.createElement("span");
    p.label.dir = "ltr";
    p.label.style.cssText =
      "direction:ltr;opacity:.7;font-variant-numeric:tabular-nums;white-space:nowrap;";
    pageBox.append(input, p.label);
    const latinDigits = (v) =>
      String(v).replace(/[۰-۹٠-٩]/g, (d) => "۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(d) % 10);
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
      const raw = latinDigits(input.value).replace(/\D/g, "");
      const n = parseInt(raw, 10);
      if (!raw || isNaN(n)) {
        syncInput();
        shake();
        flash("#f87171");
        return;
      }
      const page = Math.min(Math.max(1, n), p.total);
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
      input.style.borderColor = "#60a5fa";
      input.style.boxShadow = "0 0 0 2px rgba(96,165,250,.35)";
      input.select();
    });
    input.addEventListener("mouseup", (e) => e.preventDefault());
    input.addEventListener("blur", () => {
      input.style.boxShadow = "none";
      if (!flashTimer) input.style.borderColor = "rgba(255,255,255,.25)";
      if (skipBlurCommit) {
        skipBlurCommit = false;
        syncInput();
      } else commit();
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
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
    p.zoomLabel = mk("100%", "اندازه واقعی", () => setZoom(1, true));
    p.zoomLabel.style.fontSize = ".8rem";
    p.zoomLabel.style.minWidth = "3rem";
    const sep = document.createElement("span");
    sep.textContent = "|";
    sep.style.opacity = ".4";
    bar.append(
      mk(">", "صفحه قبل", () => {
        const q = getPos();
        goTo(q.off > 0.05 ? q.page : q.page - 1);
      }),
      pageBox,
      mk("<", "صفحه بعد", () => goTo(getPos().page + 1)),
      sep,
      mk("−", "کوچک‌نمایی", () => setZoom(p.zoom / ZOOM_STEP, true)),
      p.zoomLabel,
      mk("+", "بزرگ‌نمایی", () => setZoom(p.zoom * ZOOM_STEP, true)),
    );
    updateLabel();
    return bar;
  }
  function state() {
    if (!p.layout.length) return { ...p.pos, zoom: p.zoom, x: p.x };
    return { ...getPos(), zoom: p.zoom, x: getX() };
  }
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
    p.token++;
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
  };
}

// operator keyboard: ← → one page, + − zoom, 0 resets, G focuses go-to-page.
// acts on the PDF I touched last, or the first PDF on screen.
document.removeEventListener("keydown", onPresentKeydown); // idempotent registration
document.addEventListener("keydown", onPresentKeydown);
function onPresentKeydown(e) {
  if (e.defaultPrevented) return; // a duplicate listener already handled this press
  if (!canOp || !slots.size) return;
  if (e.target.closest?.("input, textarea, select")) return;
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

// ---- Restore on load (late joiners / refresh) ----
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

// presentationStopBtn?.addEventListener("click", stopPresentation);

// ==============================
// Users section menu: lower all hands
// ==============================
let openUsersMenu = null;
let openUsersMenuBtn = null;

function closeUsersMenu() {
  if (!openUsersMenu) return;
  openUsersMenu.remove();
  openUsersMenu = null;
  if (openUsersMenuBtn) {
    openUsersMenuBtn.setAttribute("aria-expanded", "false");
    openUsersMenuBtn = null;
  }
}

function openUsersMenuFor(btn) {
  if (openUsersMenuBtn === btn) return closeUsersMenu();
  closeUsersMenu();

  // user menu
  const menu = document.createElement("div");
  menu.className = "user-menu users-menu";
  menu.setAttribute("role", "menu");

  // all hands down menu item
  const item = document.createElement("div");
  item.className = "user-menu-item";
  item.setAttribute("role", "menuitem");
  item.textContent = "پایین آوردن همه دست‌ها";
  item.addEventListener("click", (e) => {
    e.stopPropagation();
    sc.chat("", "", `${CTRL}hand-down-all`);
    handStates.clear();
    renderUsers();
    closeUsersMenu();
  });
  menu.appendChild(item);

  // hide all users check item
  if (canOp) {
    const hideItem = document.createElement("label");
    hideItem.className = "user-menu-item";
    hideItem.setAttribute("role", "menuitemcheckbox");
    hideItem.setAttribute("aria-checked", String(hideUsers));
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = hideUsers;
    cb.addEventListener("change", () => {
      hideItem.setAttribute("aria-checked", String(cb.checked));
      toggleHideUsers(cb.checked);
    });
    const hideText = document.createElement("span");
    hideText.textContent = "عدم نمایش کاربران به یکدیگر";
    hideItem.append(cb, hideText);
    menu.appendChild(hideItem);
  }

  // export users menu item
  if (canOp) {
    const exportItem = document.createElement("div");
    exportItem.className = "user-menu-item";
    exportItem.setAttribute("role", "menuitem");
    exportItem.style.cursor = "pointer";
    exportItem.textContent = "دریافت خروجی از کاربران حاضر";
    exportItem.addEventListener("click", (e) => {
      e.stopPropagation();
      closeUsersMenu();
      exportUsersCSV();
    });
    menu.appendChild(exportItem);
  }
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

  openUsersMenu = menu;
  openUsersMenuBtn = btn;
  btn.setAttribute("aria-expanded", "true");
}

async function toggleHideUsers(hidden) {
  closeUsersMenu();
  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  const res = await fetch(`/r/${group}/users/hide/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRFToken": csrf },
    body: JSON.stringify({ hidden }),
  }).catch(() => null);
  if (!res || !res.ok) return notify("خطا در تغییر وضعیت نمایش کاربران");
  const data = await res.json();
  hideUsers = !!data.hidden;
  renderUsers();
  sc.chat("", "", `${CTRL}hideusers:${hideUsers ? 1 : 0}`);
  notify(hideUsers ? "کاربران به یکدیگر نمایش داده نمی‌شوند" : "نمایش کاربران برای همه فعال شد");
}

const usersMenuBtn = document.createElement("button");
usersMenuBtn.type = "button";
usersMenuBtn.className = "users-menu-btn"; // NOT .user-menu-btn — that's the per-row one
usersMenuBtn.setAttribute("aria-haspopup", "menu");
usersMenuBtn.setAttribute("aria-expanded", "false");
usersMenuBtn.title = "گزینه‌های کاربران";
usersMenuBtn.setAttribute("aria-label", usersMenuBtn.title);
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

document.addEventListener("click", (e) => {
  if (e.target.closest(".users-menu")) return;
  if (e.target.closest(".users-menu-btn")) return;
  closeUsersMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openUsersMenu) {
    const btn = openUsersMenuBtn; // grab before close() nulls it
    closeUsersMenu();
    btn?.focus();
  }
});

// =======================
// Operator room timer
// =======================
const OP_TIMER_KEY = `xroom:optimer:${group}`;
const OP_TIMER_MAX_AGE = 24 * 60 * 60 * 1000;
const faDigits = (s) => String(s).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[d]); // keep if already defined

let opTimer = { el: null, timer: null, start: 0 };
let roomTimerSynced = false;

async function syncRoomTimer() {
  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  try {
    const res = await fetch(`/r/${group}/timer/`, {
      method: canOp ? "POST" : "GET",
      headers: csrf ? { "X-CSRFToken": csrf } : {},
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

function renderOpTimer(start) {
  if (opTimer.el) return;
  const el = document.createElement("span");
  el.className = "op-timer";
  el.title = "زمان حضور مدیر در اتاق";
  el.setAttribute("data-norec", "");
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

function updateOpTimerStart(start) {
  if (!Number.isFinite(start) || start <= 0) return;
  if (opTimer.el) {
    opTimer.start = start;
    return;
  } // live tick picks it up next beat
  renderOpTimer(start);
}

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

// ==============================
// Promoted cams (operator feature)
// ==============================
const promotedCams = new Set(); // stream ids that are shown in the shared area
let promotedCamsEl = null;

const SVG_EXPAND =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 1a.5.5 0 0 0-.5.5v4a.5.5 0 0 1-1 0v-4A1.5 1.5 0 0 1 1.5 0h4a.5.5 0 0 1 0 1zM10 .5a.5.5 0 0 1 .5-.5h4A1.5 1.5 0 0 1 16 1.5v4a.5.5 0 0 1-1 0v-4a.5.5 0 0 0-.5-.5h-4a.5.5 0 0 1-.5-.5M.5 10a.5.5 0 0 1 .5.5v4a.5.5 0 0 0 .5.5h4a.5.5 0 0 1 0 1h-4A1.5 1.5 0 0 1 0 14.5v-4a.5.5 0 0 1 .5-.5m15 0a.5.5 0 0 1 .5.5v4a1.5 1.5 0 0 1-1.5 1.5h-4a.5.5 0 0 1 0-1h4a.5.5 0 0 0 .5-.5v-4a.5.5 0 0 1 .5-.5"/></svg>';
const SVG_COLLAPSE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M.146.146a.5.5 0 0 1 .708 0L8 7.293l7.146-7.147a.5.5 0 0 1 .708.708L8.707 8l7.147 7.146a.5.5 0 0 1-.708.708L8 8.707l-7.146 7.147a.5.5 0 0 1-.708-.708L7.293 8 .146.854a.5.5 0 0 1 0-.708"/></svg>';

function ensurePromotedCamsEl() {
  if (promotedCamsEl && promotedCamsEl.isConnected) return promotedCamsEl;
  promotedCamsEl = document.createElement("div");
  promotedCamsEl.className = "promoted-cams";
  promotedCamsEl.hidden = true;
  shareArea.appendChild(promotedCamsEl);
  return promotedCamsEl;
}

function updatePromotedCamsLayout() {
  if (!promotedCamsEl) return;
  const count = promotedCamsEl.querySelectorAll(":scope > .cam-tile").length;
  if (count === 0) {
    promotedCamsEl.hidden = true;
    promotedCamsEl.style.gridTemplateColumns = "";
    promotedCamsEl.style.gridTemplateRows = "";
    return;
  }
  promotedCamsEl.hidden = false;
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  promotedCamsEl.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  promotedCamsEl.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
}

function createCamTile(streamId, videoEl) {
  const tile = document.createElement("div");
  tile.id = "t-" + streamId;
  tile.className = "cam-tile";
  tile.dataset.streamId = streamId;
  tile.appendChild(videoEl);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cam-promote-btn";
  btn.setAttribute("aria-label", "نمایش در صفحه اشتراک‌گذاری");
  btn.title = "نمایش در صفحه اشتراک‌گذاری";
  btn.innerHTML =
    `<span class="icon-promote">${SVG_EXPAND}</span>` +
    `<span class="icon-demote">${SVG_COLLAPSE}</span>`;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!canOp) return;
    if (promotedCams.has(streamId)) demoteCam(streamId);
    else promoteCam(streamId);
  });
  tile.appendChild(btn);
  return tile;
}

function rearrangeCamTile(streamId) {
  const tile = document.getElementById("t-" + streamId);
  if (!tile) return;
  const isPromoted = promotedCams.has(streamId);
  const target = isPromoted ? ensurePromotedCamsEl() : camsArea;
  target.appendChild(tile);
  const btn = tile.querySelector(".cam-promote-btn");
  if (btn) {
    btn.classList.toggle("is-promoted", isPromoted);
    btn.title = isPromoted ? "خروج از صفحه اشتراک‌گذاری" : "نمایش در صفحه اشتراک‌گذاری";
    btn.setAttribute("aria-label", btn.title);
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
