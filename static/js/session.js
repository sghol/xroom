// static/js/session.js
const group = JSON.parse(document.getElementById("galene-group").textContent);
const token = JSON.parse(document.getElementById("galene-token").textContent);
const wsUrl = JSON.parse(document.getElementById("galene-ws").textContent);

const sc = new ServerConnection();
window.sc = sc;

let joined = false;
let canPresent = false;
let screenStream = null; // the upstream for the screen share, if active

sc.onconnected = function () {
  // Check ServerConnection.prototype.join in protocol.js for the exact signature.
  this.join(group, "user", { type: "token", token: token });
};

sc.onjoined = function (kind, g, perms, status, data, message) {
  console.log("onjoined:", kind, g, perms, status, data, message);
  if (kind === "join" || kind === "change") {
    joined = true;
    canPresent = Array.isArray(perms) ? perms.includes("present") : true;
    if (kind === "join") {
      sc.request({ "": ["audio", "video"], screenshare: ["audio", "video"] });
    }
  } else if (kind === "fail") {
    joined = false;
    console.error("join failed:", status, data, message);
  } else if (kind === "leave") {
    joined = false;
  }
};

sc.onclose = function (code, reason) {
  joined = false;
  console.warn("connection closed:", code, reason);
};

sc.connect(wsUrl);
sc.socket.addEventListener("message", (e) => console.log("ws<-", e.data));

// ---- Screen share ----
function stopScreenShare() {
  if (screenStream) {
    screenStream.close();
    screenStream = null;
  }
  document.getElementById("btn-screen").classList.remove("active");
}

document.getElementById("btn-screen").addEventListener("click", async () => {
  if (!joined) {
    console.warn("not joined yet");
    return;
  }
  if (!canPresent) {
    console.warn("token does not grant 'present' permission");
    return;
  }
  if (screenStream) {
    // second click stops sharing
    stopScreenShare();
    return;
  }
  try {
    const displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
    });
    const up = sc.newUpStream();
    up.label = "screenshare";
    up.stream = displayStream;
    displayStream.getTracks().forEach((track) => up.pc.addTrack(track, displayStream));
    up.onclose = () => {
      displayStream.getTracks().forEach((t) => t.stop());
      screenStream = null;
      document.getElementById("btn-screen").classList.remove("active");
    };
    displayStream.getVideoTracks()[0].onended = stopScreenShare;
    screenStream = up;
    document.getElementById("btn-screen").classList.add("active");
  } catch (err) {
    console.error("Screen share failed:", err);
  }
});

// ---- Leave ----
document.getElementById("btn-leave").addEventListener("click", () => {
  stopScreenShare();
  sc.close();
  window.location.href = "/"; // change to wherever users should land
});

const screenArea = document.querySelector(".room-screen");

sc.ondownstream = function (stream) {
  stream.onclose = function () {
    const el = document.getElementById("v-" + stream.id);
    if (el) el.remove();
  };
  stream.ondowntrack = function () {
    let video = document.getElementById("v-" + stream.id);
    if (!video) {
      video = document.createElement("video");
      video.id = "v-" + stream.id;
      video.autoplay = true;
      video.playsInline = true;
      video.controls = true;
      video.style.maxWidth = "100%";
      screenArea.appendChild(video);
    }
    video.srcObject = stream.stream;
    video.play().catch(() => {});   // if the browser blocks it, the play button stays
  };
};

// ---- Leave ----
document.getElementById("btn-leave").addEventListener("click", async () => {
  stopScreenShare();
  sc.close();
  const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
  await fetch(`/r/${group}/logout/`, { method: "POST", headers: { "X-CSRFToken": csrf } });
  window.location.href = `/c/${group}/`;
});

// ---- Camera ----
let camStream = null;

function stopCamera() {
  if (camStream) {
    camStream.close();
    camStream = null;
  }
  document.getElementById("v-local-cam")?.remove();
  document.getElementById("btn-cam").classList.remove("active");
}

document.getElementById("btn-cam").addEventListener("click", async () => {
  if (!joined) return console.warn("not joined yet");
  if (!canPresent) return console.warn("no 'present' permission");
  if (camStream) return stopCamera();   // second click turns it off

  let media = null;
  let up = null;
  try {
    media = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal:480 }, frameRate: { ideal: 24 } },
      audio: false,
    });

    up = sc.newUpStream();
    up.label = "camera";
    up.stream = media;
    media.getTracks().forEach(track => {
      if (up.labels) up.labels[track.id] = track.kind;   // only newer protocol.js has this
      up.pc.addTrack(track, media);
    });
    up.onclose = () => {
      media.getTracks().forEach(t => t.stop());   // turns the camera light off
      camStream = null;
      document.getElementById("v-local-cam")?.remove();
      document.getElementById("btn-cam").classList.remove("active");
    };

    const preview = document.createElement("video");
    preview.id = "v-local-cam";
    preview.autoplay = true;
    preview.muted = true;
    preview.playsInline = true;
    preview.srcObject = media;
    document.querySelector(".room-users").prepend(preview);

    camStream = up;
    document.getElementById("btn-cam").classList.add("active");
  } catch (err) {
    console.error("Camera failed:", err);
    // don't leave the camera running or a half-built stream behind
    media?.getTracks().forEach(t => t.stop());
    try { up?.close(); } catch (_) {}
  }
});

// ---- Microphone ----
let micStream = null;

function stopMic() {
  if (micStream) {
    micStream.close();
    micStream = null;
  }
  document.getElementById("btn-mic").classList.remove("active");
}

document.getElementById("btn-mic").addEventListener("click", async () => {
  if (!joined) return console.warn("not joined yet");
  if (!canPresent) return console.warn("no 'present' permission");
  if (micStream) return stopMic();   // second click turns it off

  let media = null;
  let up = null;
  try {
    media = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    up = sc.newUpStream();
    up.label = "microphone";
    up.stream = media;
    media.getTracks().forEach(track => {
      if (up.labels) up.labels[track.id] = track.kind;
      up.pc.addTrack(track, media);
    });
    up.onclose = () => {
      media.getTracks().forEach(t => t.stop());   // releases the microphone
      micStream = null;
      document.getElementById("btn-mic").classList.remove("active");
    };

    micStream = up;
    document.getElementById("btn-mic").classList.add("active");
  } catch (err) {
    console.error("Mic failed:", err);   // NotAllowedError = blocked, NotFoundError = no microphone
    media?.getTracks().forEach(t => t.stop());
    try { up?.close(); } catch (_) {}
  }
});

stream.ondowntrack = function (track) {
  const isAudioOnly = stream.label === "microphone";
  const tag = isAudioOnly ? "audio" : "video";

  let el = document.getElementById("v-" + stream.id);
  if (!el) {
    el = document.createElement(tag);
    el.id = "v-" + stream.id;
    el.autoplay = true;
    if (!isAudioOnly) {
      el.playsInline = true;
      el.controls = true;
      if (stream.label === "camera") el.classList.add("cam");
    }
    (isAudioOnly ? document.body : screenArea).appendChild(el);
  }
  el.srcObject = stream.stream;
  el.play().catch(() => {});
};
