// static/js/session.js
const group = JSON.parse(document.getElementById("galene-group").textContent);
const token = JSON.parse(document.getElementById("galene-token").textContent);
const wsUrl = JSON.parse(document.getElementById("galene-ws").textContent);

const sc = new ServerConnection();
window.sc = sc;

const screenArea = document.querySelector(".room-screen");

let joined = false;
let canPresent = false;
let screenStream = null; // upstream for the screen share, if active
let camStream = null; // upstream for the camera, if active
let micStream = null; // upstream for the microphone, if active

const $ = (id) => document.getElementById(id);
function notify(text) {
  let n = $("notice");
  if (!n) {
    n = document.createElement("div");
    n.id = "notice";
    n.className = "alert alert-warning position-fixed bottom-0 start-50 translate-middle-x m-3";
    n.style.zIndex = 2000;
    document.body.appendChild(n);
  }
  n.textContent = text;
  n.hidden = false;
  clearTimeout(n._t);
  n._t = setTimeout(() => (n.hidden = true), 6000);
}

// ---- Connection ----
sc.onconnected = function () {
  this.join(group, "user", { type: "token", token: token });
};

sc.onjoined = function (kind, g, perms) {
  if (kind === "join" || kind === "change") {
    joined = true;
    canPresent = Array.isArray(perms) ? perms.includes("present") : true;
    // students and guests can't present, so don't show them controls that do nothing
    ["btn-mic", "btn-cam"].forEach((id) => {
      $(id).hidden = !canPresent;
    });
    $("btn-screen").hidden = !canPresent || !navigator.mediaDevices?.getDisplayMedia;
    if (kind === "join") {
      sc.request({ "": ["audio", "video"], screenshare: ["audio", "video"] });
    }
  } else if (kind === "fail") {
    joined = false;
    console.error("join failed:", g);
  } else if (kind === "leave") {
    joined = false;
  }
};

sc.onclose = function (code, reason) {
  joined = false;
  console.warn("connection closed:", code, reason);
};

// ---- Receiving streams (screen share, camera, microphone) ----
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

// ---- Screen share ----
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
}

$("btn-screen").addEventListener("click", async () => {
  if (!joined) return notify("هنوز به اتاق وصل نشده‌اید");
  if (!canPresent) return notify("اجازه ارسال تصویر یا صدا ندارید");
  if (screenStream) return stopScreenShare(); // second click stops sharing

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
    };
    media.getVideoTracks()[0].onended = stopScreenShare; // user clicked Firefox's "Stop sharing"

    screenStream = up;
    showScreenPreview(media);
    $("btn-screen").classList.add("active");
  } catch (err) {
    // NotAllowedError also happens when the user just cancels the picker
    if (err.name === "NotAllowedError") console.info("screen share cancelled");
    else console.error("Screen share failed:", err);
    media?.getTracks().forEach((t) => t.stop());
    try {
      up?.close();
    } catch (_) {}
  }
});

// ---- Camera ----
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
}

$("btn-cam").addEventListener("click", async () => {
  if (!joined) return console.warn("not joined yet");
  if (!canPresent) return console.warn("no 'present' permission");
  if (camStream) return stopCamera(); // second click turns it off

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
  } catch (err) {
    console.error("Camera failed:", err);
    notify("دوربین: " + err.name);
    media?.getTracks().forEach((t) => t.stop());
    try {
      up?.close();
    } catch (_) {}
  }
});

// ---- Microphone ----
function stopMic() {
  if (micStream) {
    micStream.close();
    micStream = null;
  }
  $("btn-mic").classList.remove("active");
}

$("btn-mic").addEventListener("click", async () => {
  if (!joined) return console.warn("not joined yet");
  if (!canPresent) return console.warn("no 'present' permission");
  if (micStream) return stopMic(); // second click turns it off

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
    };

    micStream = up;
    $("btn-mic").classList.add("active");
  } catch (err) {
    console.error("Mic failed:", err); // NotAllowedError = blocked, NotFoundError = no microphone
    media?.getTracks().forEach((t) => t.stop());
    try {
      up?.close();
    } catch (_) {}
  }
});

// ---- Leave (one handler: stop everything, log out of Django, go to the login page) ----
$("btn-leave").addEventListener("click", async () => {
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

// ---- User list ----
const users = new Map();

function roleLabel(perms) {
  if (perms.includes("op")) return "مدیر";
  if (perms.includes("present")) return "ارائه‌دهنده";
  return "";
}

function renderUsers() {
  const list = [...users.values()].sort(
    (a, b) =>
      roleLabel(b.permissions).length - roleLabel(a.permissions).length ||
      a.username.localeCompare(b.username, "fa"),
  );

  console.log(list);

  const title = document.createElement("h6");
  title.className = "room-users-title";
  title.textContent = `کاربران (${list.length})`;

  const ul = document.createElement("ul");
  ul.className = "list-unstyled m-0";
  for (const u of list) {
    const li = document.createElement("li");
    li.className = "room-user";

    const name = document.createElement("span");
    name.textContent = u.username || "—"; // textContent, never innerHTML
    li.appendChild(name);

    const role = roleLabel(u.permissions);
    if (role) {
      const badge = document.createElement("span");
      badge.className = "badge text-bg-primary ms-2";
      badge.textContent = role;
      li.appendChild(badge);
    }
    ul.appendChild(li);
  }
  usersArea.replaceChildren(title, ul);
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
  if (m.type !== "user") return;
  if (m.kind === "delete") users.delete(m.id);
  else {
    const p = parseUser(m.username || "");
    users.set(m.id, { id: m.id, username: p.name, key: p.key, permissions: m.permissions || [] });
  }
  renderUsers();
});

// ---- Chat ----
function saveChat(text, toKey, toName) {
  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  fetch(`/r/${group}/chat/send/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRFToken": csrf },
    body: JSON.stringify({ text, to_key: toKey, to_name: toName }),
  }).catch(() => {});
}

fetch(`/r/${group}/chat/`)
  .then((r) => r.json())
  .then(({ messages }) => {
    (messages || []).forEach((m) =>
      addChat({
        name: m.name,
        text: m.text,
        time: m.time,
        mine: m.mine,
        priv: m.priv,
        toName: m.to_name,
      }),
    );
  })
  .catch(() => {});

const chatLog = document.querySelector(".chat-log");
const chatForm = document.querySelector(".chat-form");
const chatInput = document.querySelector(".chat-input");
const chatTo = document.querySelector(".chat-to");

const isPresenterPerms = (perms) => perms.includes("present") || perms.includes("op");

function addChat({ name, text, time, mine, priv, toName }) {
  const row = document.createElement("div");
  row.className = "chat-msg" + (mine ? " mine" : "");

  const head = document.createElement("div");
  head.className = "chat-head";
  const who = document.createElement("strong");
  who.textContent = mine ? "شما" : name || "—";
  head.appendChild(who);
  if (priv) {
    const tag = document.createElement("span");
    // tag.className = "badge text-bg-secondary ms-1";
    // tag.textContent = mine ? `خصوصی به ${toName}` : "خصوصی";
    head.appendChild(tag);
  }
  const t = document.createElement("small");
  t.className = "chat-time";
  t.textContent = new Date(time || Date.now()).toLocaleTimeString("fa-IR", {
    hour: "2-digit",
    minute: "2-digit",
  });
  head.appendChild(t);

  const body = document.createElement("div");
  body.className = "chat-text";
  body.textContent = text; // textContent: user text is never parsed as HTML

  row.append(head, body);
  chatLog.appendChild(row);
  while (chatLog.children.length > 200) chatLog.firstChild.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
}

// presenter's "send to" dropdown: everyone, or one person
function updateChatTargets() {
  chatTo.hidden = !canPresent;
  if (!canPresent) return;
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
chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!joined) return notify("هنوز به اتاق وصل نشده‌اید");
  const text = chatInput.value.trim();
  if (!text) return;
  if (Date.now() - lastSent < 1000) return; // 1 message per second
  lastSent = Date.now();

  if (canPresent) {
    const dest = chatTo.value; // "" = everyone
    sc.chat("", dest, text);
    const target = users.get(dest);
    if (!dest) saveChat(text, "", "");
    else if (target?.key) saveChat(text, target.key, target.username); // never save a private message as a broadcast
    addChat({
      text,
      time: Date.now(),
      mine: true,
      priv: !!dest,
      toName: users.get(dest)?.username,
    });
  } else {
    const presenters = [...users.values()].filter((u) => isPresenterPerms(u.permissions));
    if (!presenters.length) return notify("مدرس در اتاق نیست");
    presenters.forEach((p) => sc.chat("", p.id, text));
    saveChat(text, "presenters", "");
    addChat({ text, time: Date.now(), mine: true, priv: true, toName: "مدرس" });
  }
  chatInput.value = "";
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
  if (m.source && m.source === sc.id) return; // my own message, already shown

  const sender = users.get(m.source);
  const fromPresenter = sender ? isPresenterPerms(sender.permissions) : !!m.privileged;
  const priv = !!m.dest;

  // participants see only: private messages to them, and broadcasts from presenters
  if (!canPresent && !priv && !fromPresenter) return;

  addChat({
    name: m.username || sender?.username,
    text: m.value,
    time: m.time,
    mine: false,
    priv,
  });
  // markUnread();
});

// ---- Mobile: open/close the sidebar ----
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

// ---- Recording ----
let canRecord = false;
const recBtn = $("btn-record");
recBtn.hidden = true;

// the server decides: Galene adds a user named RECORDING to the group while it records
const isRecording = () => [...users.values()].some((u) => u.username === "RECORDING");

function setRecording(on) {
  recBtn.classList.toggle("active", on);
  recBtn.title = on ? "توقف ضبط" : "شروع ضبط";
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
    recBtn.hidden = !canRecord;
  }
  // follows the real state, including after a reload or when another presenter starts/stops it
  if (m.type === "user") setRecording(isRecording());
  if (m.type === "usermessage" && m.kind === "error" && m.value) notify(m.value);
});

recBtn.addEventListener("click", () => {
  if (!joined || !canRecord) return;
  const kind = isRecording() ? "unrecord" : "record"; // decided by server state, not by the button
  if (typeof sc.groupAction === "function") sc.groupAction(kind);
  else sc.send({ type: "groupaction", source: sc.id, kind });
  recBtn.disabled = true; // avoid double clicks while the server answers
  setTimeout(() => (recBtn.disabled = false), 1500);
});

setRecording(false);

// ---- Speaker: mute what I hear ----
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

