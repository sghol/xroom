// static/js/ui-recorder.js
// Records the ROOM, re-rendered onto a canvas that replicates room.css exactly:
// RTL, natural-* palette, circuit-board screen, Path2D icons from room_session.html.
// Globals from session.js used bare (same global lexical scope): joined, canOp, canRecord,
// group, notify, setRecording, screenArea, camsArea, chatLog, screenStream, camStream,
// micStream, users, speakerMuted, sc.

const UIRecorder = (() => {
  const CFG = { W: 1280, H: 720, FPS: 30, VIDEO_BPS: 3_000_000, AUDIO_BPS: 128_000 };
  const HEADER = 48,
    SIDE_W = 280,
    PAD = 8;
  const FONT = "Arad, Tahoma, sans-serif";

  // exact values from room.css
  const C = {
    header: "#1c1917", // --natural-900
    logo: "#00FF7F",
    side: "#44403c", // --natural-700
    title: "#292524", // --natural-800
    blue: "#1e90ff", // dodgerblue
    red: "#ef4444", // --red-500
    green: "#198754",
    screen: "#57534e", // --natural-600
    n300: "#d6d3d1",
    n400: "#a8a29e",
    n500: "#78716c",
    text: "#ffffff",
    input: "#ffffff",
    inputText: "#1c1917",
    btnPrimary: "#0d6efd",
  };

  const MIME = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"].find(
    (t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t),
  );

  // ---- SVG paths copied from room_session.html ----
  const PATH = {
    logo: new Path2D(
      "M386.357544 201.78561l19.904039 33.683757q51.035996 88.292273 148.004388 274.573658l63.794995-120.95531c31.642317-59.712115 64.305355-118.40351 98.499472-177.094906l6.124319-10.207199c117.89315-193.426424 233.744861-255.179979 317.443894-148.004388 51.035996 69.919314 74.002194 215.371902 66.346795 391.446088a1271.306656 1271.306656 0 0 1-90.333713 441.461364c-67.367514 144.431868-179.136345 184.239945-281.208337 62.774275l-9.696839-11.738279c-29.090518-36.745917-85.740473-114.320631-170.460226-233.744861L475.160177 817.27972c-51.035996 68.898594-83.188673 113.299911-102.071991 134.735029-102.071992 121.46567-213.840823 81.657593-281.208337-62.774275A1271.306656 1271.306656 0 0 1 1.035776 445.22731C-5.088543 269.153124 15.836215 123.700536 68.91365 51.739782 154.143763-55.435809 268.464394 8.359186 386.357544 201.78561zM154.143763 119.107297c-32.663037 42.870236-51.035996 168.929146-43.890956 321.526773a1160.558545 1160.558545 0 0 0 79.616154 400.632568c38.276997 82.678313 59.712115 90.333713 102.071991 39.297716l17.352239-22.455838c31.642317-40.828797 87.781913-117.38279 167.398066-230.172341l10.207199-14.800439-51.035996-96.968392C379.212505 405.929593 335.321549 326.31344 307.251751 276.298164L295.003112 255.883766a408.287967 408.287967 0 0 0-118.91387-140.348989c-12.758999-7.145039-14.290079-7.145039-22.455838 3.57252z m801.265135 0c-7.655399-10.717559-9.186479-10.717559-22.455838-3.57252A421.046966 421.046966 0 0 0 814.03919 255.883766l-17.862599 30.111237q-51.035996 92.885512-163.315187 303.153815l-11.738279 22.966198 62.774275 87.781913q102.071992 143.921508 132.693589 179.136346c42.870236 51.035996 64.305355 43.380596 102.071992-39.297717a1160.558545 1160.558545 0 0 0 80.126513-400.632567c7.145039-153.107987-11.227919-278.656537-43.890956-321.526774z",
    ),
    person: new Path2D("M3 14s-1 0-1-1 1-4 6-4 6 3 6 4-1 1-1 1zm5-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6"),
    dots: new Path2D(
      "M9.5 13a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0",
    ),
    chevron: new Path2D(
      "M1.646 4.646a.5.5 0 0 1 .708 0L8 10.293l5.646-5.647a.5.5 0 0 1 .708.708l-6 6a.5.5 0 0 1-.708 0l-6-6a.5.5 0 0 1 0-.708",
    ),
    cast1: new Path2D(
      "m7.646 9.354-3.792 3.792a.5.5 0 0 0 .353.854h7.586a.5.5 0 0 0 .354-.854L8.354 9.354a.5.5 0 0 0-.708 0",
    ),
    cast2: new Path2D(
      "M11.414 11H14.5a.5.5 0 0 0 .5-.5v-7a.5.5 0 0 0-.5-.5h-13a.5.5 0 0 0-.5.5v7a.5.5 0 0 0 .5.5h3.086l-1 1H1.5A1.5 1.5 0 0 1 0 10.5v-7A1.5 1.5 0 0 1 1.5 2h13A1.5 1.5 0 0 1 16 3.5v7a1.5 1.5 0 0 1-1.5 1.5h-2.086z",
    ),
    micOff: [
      new Path2D(
        "M13 8c0 .564-.094 1.107-.266 1.613l-.814-.814A4 4 0 0 0 12 8V7a.5.5 0 0 1 1 0zm-5 4c.818 0 1.578-.245 2.212-.667l.718.719a5 5 0 0 1-2.43.923V15h3a.5.5 0 0 1 0 1h-7a.5.5 0 0 1 0-1h3v-2.025A5 5 0 0 1 3 8V7a.5.5 0 0 1 1 0v1a4 4 0 0 0 4 4m3-9v4.879L5.158 2.037A3.001 3.001 0 0 1 11 3",
      ),
      new Path2D(
        "M9.486 10.607 5 6.12V8a3 3 0 0 0 4.486 2.607m-7.84-9.253 12 12 .708-.708-12-12z",
      ),
    ],
    micOn: [
      new Path2D("M5 3a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0z"),
      new Path2D(
        "M3.5 6.5A.5.5 0 0 1 4 7v1a4 4 0 0 0 8 0V7a.5.5 0 0 1 1 0v1a5 5 0 0 1-4.5 4.975V15h3a.5.5 0 0 1 0 1h-7a.5.5 0 0 1 0-1h3v-2.025A5 5 0 0 1 3 8V7a.5.5 0 0 1 .5-.5",
      ),
    ],
    camOff: new Path2D(
      "M10.961 12.365a2 2 0 0 0 .522-1.103l3.11 1.382A1 1 0 0 0 16 11.731V4.269a1 1 0 0 0-1.406-.913l-3.111 1.382A2 2 0 0 0 9.5 3H4.272zm-10.114-9A2 2 0 0 0 0 5v6a2 2 0 0 0 2 2h5.728zm9.746 11.925-10-14 .814-.58 10 14z",
    ),
    camOn: new Path2D(
      "M0 5a2 2 0 0 1 2-2h7.5a2 2 0 0 1 1.983 1.738l3.11-1.382A1 1 0 0 1 16 4.269v7.462a1 1 0 0 1-1.406.913l-3.111-1.382A2 2 0 0 1 9.5 13H2a2 2 0 0 1-2-2z",
    ),
    spkOn: [
      new Path2D(
        "M11.536 14.01A8.47 8.47 0 0 0 14.026 8a8.47 8.47 0 0 0-2.49-6.01l-.708.707A7.48 7.48 0 0 1 13.025 8c0 2.071-.84 3.946-2.197 5.303z",
      ),
      new Path2D(
        "M10.121 12.596A6.48 6.48 0 0 0 12.025 8a6.48 6.48 0 0 0-1.904-4.596l-.707.707A5.48 5.48 0 0 1 11.025 8a5.48 5.48 0 0 1-1.61 3.89z",
      ),
      new Path2D(
        "M8.707 11.182A4.5 4.5 0 0 0 10.025 8a4.5 4.5 0 0 0-1.318-3.182L8 5.525A3.5 3.5 0 0 1 9.025 8 3.5 3.5 0 0 1 8 10.475zM6.717 3.55A.5.5 0 0 1 7 4v8a.5.5 0 0 1-.812.39L3.825 10.5H1.5A.5.5 0 0 1 1 10V6a.5.5 0 0 1 .5-.5h2.325l2.363-1.89a.5.5 0 0 1 .529-.06",
      ),
    ],
    spkOff: new Path2D(
      "M6.717 3.55A.5.5 0 0 1 7 4v8a.5.5 0 0 1-.812.39L3.825 10.5H1.5A.5.5 0 0 1 1 10V6a.5.5 0 0 1 .5-.5h2.325l2.363-1.89a.5.5 0 0 1 .529-.06m7.137 2.096a.5.5 0 0 1 0 .708L12.207 8l1.647 1.646a.5.5 0 0 1-.708.708L11.5 8.707l-1.646 1.647a.5.5 0 0 1-.708-.708L10.793 8 9.146 6.354a.5.5 0 1 1 .708-.708L11.5 7.293l1.646-1.647a.5.5 0 0 1 .708 0",
    ),
    leave1: new Path2D(
      "M6 12.5a.5.5 0 0 0 .5.5h8a.5.5 0 0 0 .5-.5v-9a.5.5 0 0 0-.5-.5h-8a.5.5 0 0 0-.5.5v2a.5.5 0 0 1-1 0v-2A1.5 1.5 0 0 1 6.5 2h8A1.5 1.5 0 0 1 16 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 5 12.5v-2a.5.5 0 0 1 1 0z",
    ),
    leave2: new Path2D(
      "M.146 8.354a.5.5 0 0 1 0-.708l3-3a.5.5 0 1 1 .708.708L1.707 7.5H10.5a.5.5 0 0 1 0 1H1.707l2.147 2.146a.5.5 0 0 1-.708.708z",
    ),
  };

  let rec = null,
    chunks = [],
    startedAt = 0;
  let canvas, ctx, chrome, cctx, vTrack, ac, mixDest, timer, mo;
  let sources = new Map(),
    sinks = new Map();
  let screenId = null,
    camList = [];
  let dirty = true,
    lastSig = "",
    tick = 0;
  let stopping = null,
    resolveStop = null;

  // circuit-board background, same file the CSS loads
  let circuitImg = null,
    circuitPattern = null;
  const ci = new Image();
  ci.onload = () => {
    circuitImg = ci;
    dirty = true;
  };
  ci.src = "/static/img/circuit-board.svg";

  const timerURL = URL.createObjectURL(
    new Blob(
      [
        `let t;onmessage=e=>{clearInterval(t);if(e.data==="start")t=setInterval(()=>postMessage(0),${1000 / CFG.FPS})}`,
      ],
      { type: "text/javascript" },
    ),
  );

  // ---------- helpers ----------
  function rr(c, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }
  function icon(c, path, x, y, s, color, evenodd) {
    c.save();
    c.translate(x, y);
    c.scale(s / 16, s / 16);
    c.fillStyle = color;
    c.fill(path, evenodd ? "evenodd" : "nonzero");
    c.restore();
  }
  function iconList(c, paths, x, y, s, color, evenodd) {
    for (const p of paths) icon(c, p, x, y, s, color, evenodd);
  }
  function ellipsize(c, text, maxW) {
    if (c.measureText(text).width <= maxW) return text;
    while (text.length && c.measureText(text + "…").width > maxW) text = text.slice(0, -1);
    return text + "…";
  }
  function wrap(c, text, maxW) {
    const words = String(text || "").split(/\s+/),
      lines = [];
    let line = "";
    for (const w of words) {
      const t = line ? line + " " + w : w;
      if (c.measureText(t).width > maxW && line) {
        lines.push(line);
        line = w;
      } else line = t;
    }
    if (line) lines.push(line);
    return lines.length ? lines : [""];
  }
  function drawContain(c, v, r) {
    if (!v?.videoWidth) return;
    const s = Math.min(r.w / v.videoWidth, r.h / v.videoHeight);
    const dw = v.videoWidth * s,
      dh = v.videoHeight * s;
    c.drawImage(v, r.x + (r.w - dw) / 2, r.y + (r.h - dh) / 2, dw, dh);
  }
  function drawCover(c, v, r) {
    if (!v?.videoWidth) return;
    const s = Math.max(r.w / v.videoWidth, r.h / v.videoHeight);
    const dw = v.videoWidth * s,
      dh = v.videoHeight * s;
    c.drawImage(v, r.x + (r.w - dw) / 2, r.y + (r.h - dh) / 2, dw, dh);
  }

  // ---------- live sinks (unchanged logic) ----------
  function rescanSinks() {
    const want = new Map();
    const remoteScreen = screenArea.querySelector(":scope > video");
    const sSrc = remoteScreen?.srcObject || screenStream?.stream;
    if (sSrc?.active)
      want.set(sSrc.id, {
        stream: sSrc,
        kind: "screen",
        label: remoteScreen ? "اشتراک صفحه" : "اشتراک شما",
        local: !remoteScreen,
      });
    document.querySelectorAll(".room-cams video").forEach((v) => {
      const s = v.srcObject;
      if (!s?.active) return;
      const local = v.id === "v-local-cam" || s === camStream?.stream;
      want.set(s.id, { stream: s, kind: "cam", label: local ? "شما" : "دوربین", local });
    });
    for (const [id, s] of sinks) {
      if (!want.has(id)) {
        s.el.pause();
        s.el.srcObject = null;
        s.el.remove();
        sinks.delete(id);
      }
    }
    for (const [id, w] of want) {
      if (!sinks.has(id)) {
        const el = document.createElement("video");
        el.muted = true;
        el.playsInline = true;
        el.autoplay = true;
        el.style.cssText =
          "position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1";
        el.srcObject = w.stream;
        document.body.appendChild(el);
        el.play().catch(() => {});
        sinks.set(id, { ...w, el });
      }
    }
    screenId = [...want.entries()].find(([, w]) => w.kind === "screen")?.[0] || null;
    camList = [...sinks.values()].filter((s) => s.kind === "cam").slice(0, 4);
  }

  function scanAudio() {
    const live = new Set();
    document.querySelectorAll("audio, video").forEach((el) => {
      const s = el.srcObject;
      if (s && s.getAudioTracks().length) live.add(s);
    });
    if (micStream?.stream?.active) live.add(micStream.stream);
    for (const s of live) {
      if (!sources.has(s.id)) {
        try {
          const src = ac.createMediaStreamSource(s);
          src.connect(mixDest);
          sources.set(s.id, src);
        } catch (_) {}
      }
    }
    for (const [id, src] of sources) {
      if (![...live].some((s) => s.id === id)) {
        src.disconnect();
        sources.delete(id);
      }
    }
  }

  // ---------- data ----------
  function roleLabel(perms) {
    if (perms.includes("op")) return "مدیر";
    if (perms.includes("present")) return "ارائه‌دهنده";
    return "";
  }
  function readUsers() {
    return [...users.values()].sort(
      (a, b) =>
        roleLabel(b.permissions).length - roleLabel(a.permissions).length ||
        a.username.localeCompare(b.username, "fa"),
    );
  }

  function readChat() {
    return [...chatLog.querySelectorAll(".chat-msg")]
      .slice(-40)
      .filter((row) => {
        // Filter out the recording download link so it doesn't get burned into the video
        const text = row.querySelector(".chat-text")?.textContent || "";
        return !text.includes("لینک دانلود:");
      })
      .map((row) => ({
        mine: row.classList.contains("mine"),
        name: row.querySelector(".chat-head strong")?.textContent || "—",
        time: row.querySelector(".chat-time")?.textContent || "",
        text: row.querySelector(".chat-text")?.textContent || "",
      }));
  }

  // live toolbar state, read straight from the real buttons
  function toolbarState() {
    const g = (id) => document.getElementById(id);
    const on = (id) => g(id)?.classList.contains("active");
    const hid = (id) => g(id)?.hidden;
    return {
      mic: !!on("btn-mic"),
      micHidden: !!hid("btn-mic"),
      cam: !!on("btn-cam"),
      camHidden: !!hid("btn-cam"),
      screen: !!on("btn-screen"),
      screenHidden: !!hid("btn-screen"),
      spk: !speakerMuted,
      rec: !!on("btn-record"),
      recHidden: !!hid("btn-record"),
    };
  }

  // ---------- static chrome ----------
  function buildChrome() {
    const { W, H } = CFG;
    const c = cctx;
    const t = toolbarState();
    c.direction = "rtl";
    c.textBaseline = "alphabetic";

    // ===== header (--natural-900) =====
    c.fillStyle = C.header;
    c.fillRect(0, 0, W, HEADER);

    // logo (right): green X svg + "ایکس روم"
    c.save();
    c.translate(W - 8 - 24, HEADER / 2 - 12);
    c.scale(24 / 1111, 24 / 1024);
    c.fillStyle = C.logo;
    c.fill(PATH.logo);
    c.restore();
    c.fillStyle = C.text;
    c.font = `700 18px ${FONT}`;
    c.textAlign = "right";
    c.fillText("ایکس روم", W - 8 - 24 - 8, HEADER / 2 + 6);

    // leave button (far left, red)
    iconList(c, [PATH.leave1, PATH.leave2], 12, HEADER / 2 - 10, 20, C.red, true);

    // toolbar icons, centered, RTL order: speaker, mic, cam, screen, record
    const items = [];
    items.push({ x: "spk" });
    if (!t.micHidden) items.push({ x: "mic" });
    if (!t.camHidden) items.push({ x: "cam" });
    if (!t.screenHidden) items.push({ x: "screen" });
    if (!t.recHidden) items.push({ x: "rec" });
    const gap = 44,
      total = (items.length - 1) * gap;
    let x = W / 2 + total / 2; // rightmost item
    for (const it of items) {
      const ix = x - 10,
        iy = HEADER / 2 - 10;
      if (it.x === "spk")
        iconList(c, t.spk ? PATH.spkOn : [PATH.spkOff], ix, iy, 20, C.text, false);
      if (it.x === "mic")
        iconList(c, t.mic ? PATH.micOn : PATH.micOff, ix, iy, 20, t.mic ? C.green : C.text, false);
      if (it.x === "cam")
        icon(c, t.cam ? PATH.camOn : PATH.camOff, ix, iy, 20, t.cam ? C.green : C.text, true);
      if (it.x === "screen")
        iconList(c, [PATH.cast1, PATH.cast2], ix, iy, 20, t.screen ? C.green : C.text, false);
      if (it.x === "rec") {
        c.save();
        c.translate(ix, iy);
        c.scale(20 / 16, 20 / 16);
        c.fillStyle = t.rec ? C.red : C.text;
        c.beginPath();
        c.arc(8, 8, 6, 0, 7);
        c.fill();
        c.restore();
      }
      x -= gap;
    }

    // ===== body split: sidebar right (280px), screen left =====
    const sideX = W - SIDE_W;

    // screen area (--natural-600 + circuit board)
    c.fillStyle = C.screen;
    c.fillRect(0, HEADER, sideX, H - HEADER);
    if (circuitImg) {
      if (!circuitPattern) circuitPattern = c.createPattern(circuitImg, "repeat");
      c.save();
      c.translate(PAD, HEADER + PAD);
      c.fillStyle = circuitPattern;
      c.fillRect(0, 0, sideX - 2 * PAD, H - HEADER - 2 * PAD);
      c.restore();
    }

    // sidebar (--natural-700)
    c.fillStyle = C.side;
    c.fillRect(sideX, HEADER, SIDE_W, H - HEADER);

    // cams grid (only if present)
    let y = HEADER;
    if (camList.length) {
      const cols = 2,
        tileW = (SIDE_W - 8 - 8 - 8) / cols,
        tileH = (tileW * 3) / 4;
      for (let i = 0; i < camList.length; i++) {
        const cx = sideX + 8 + (i % cols) * (tileW + 8);
        const cy = y + 8 + Math.floor(i / cols) * (tileH + 8);
        rr(c, cx, cy, tileW, tileH, 8);
        c.fillStyle = "#000";
        c.fill();
      }
      y += 8 + Math.ceil(camList.length / cols) * (tileH + 8) + 8;
    }

    // users title bar (--natural-800, 3px dodgerblue on the right edge)
    const uList = readUsers();
    c.fillStyle = C.title;
    c.fillRect(sideX, y, SIDE_W, 34);
    c.fillStyle = C.blue;
    c.fillRect(sideX + SIDE_W - 3, y, 3, 34);
    c.fillStyle = C.text;
    c.font = `600 14px ${FONT}`;
    c.textAlign = "right";
    c.fillText(`کاربران (${uList.length.toLocaleString("fa-IR")})`, sideX + SIDE_W - 12, y + 22);
    icon(c, PATH.chevron, sideX + 10, y + 9, 16, C.text, true);

    // user rows
    let uy = y + 34;
    const rowH = 26;
    for (const u of uList.slice(0, 8)) {
      const perms = u.permissions || [];
      const col = perms.includes("op") ? C.red : perms.includes("present") ? C.blue : C.n400;
      icon(c, PATH.person, sideX + SIDE_W - 8 - 16, uy + 5, 16, col, false);
      c.fillStyle = C.text;
      c.font = `400 14px ${FONT}`;
      c.textAlign = "right";
      c.fillText(
        ellipsize(c, u.username || "—", SIDE_W - 80),
        sideX + SIDE_W - 8 - 16 - 8,
        uy + 17,
      );
      if (canOp && u.id !== sc?.id) icon(c, PATH.dots, sideX + 12, uy + 5, 16, C.n400, false);
      uy += rowH;
    }

    // chat title bar
    const chatTitleY = H - 34 - 34 - Math.min(uy - y - 34, 0) - 0; // chat fills remaining space
    const chatTop = Math.max(uy + 8, H - 34 - 260);
    c.fillStyle = C.title;
    c.fillRect(sideX, chatTop, SIDE_W, 34);
    c.fillStyle = C.blue;
    c.fillRect(sideX + SIDE_W - 3, chatTop, 3, 34);
    c.fillStyle = C.text;
    c.font = `600 14px ${FONT}`;
    c.textAlign = "right";
    c.fillText("گفتگوها", sideX + SIDE_W - 12, chatTop + 22);
    icon(c, PATH.chevron, sideX + 10, chatTop + 9, 16, C.text, true);

    // chat form (bottom): blue "ارسال" left, white input right
    const formY = H - 34;
    c.fillStyle = C.side;
    c.fillRect(sideX, formY, SIDE_W, 34);
    c.fillStyle = C.btnPrimary;
    rr(c, sideX + 8, formY + 6, 52, 22, 4);
    c.fill();
    c.fillStyle = C.text;
    c.font = `400 13px ${FONT}`;
    c.textAlign = "center";
    c.fillText("ارسال", sideX + 34, formY + 21);
    c.fillStyle = C.input;
    rr(c, sideX + 68, formY + 6, SIDE_W - 76, 22, 4);
    c.fill();
    c.fillStyle = C.n400;
    c.textAlign = "right";
    c.fillText("پیام...", sideX + SIDE_W - 16, formY + 21);

    // chat bubbles (between chatTop+34 and formY)
    const msgs = readChat();
    const logTop = chatTop + 34 + 6,
      logBottom = formY - 6;
    c.font = `400 14px ${FONT}`;
    let by = logBottom;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      const maxBW = 150;
      const lines = wrap(c, m.text, maxBW - 24);
      const bw = Math.min(maxBW, Math.max(...lines.map((l) => c.measureText(l).width)) + 24);
      const bh = 18 + lines.length * 18 + 8;
      if (by - bh < logTop) break;
      by -= bh + 4;
      // RTL: mine -> left (flex-end), others -> right (flex-start)
      const bx = m.mine ? sideX + 12 : sideX + SIDE_W - 12 - bw;
      rr(c, bx, by, bw, bh, 8);
      c.fillStyle = C.n500;
      c.fill();
      c.fillStyle = C.text;
      c.font = `700 12px ${FONT}`;
      c.textAlign = "right";
      c.fillText(ellipsize(c, m.name, bw - 40), bx + bw - 12, by + 14);
      c.fillStyle = C.n300;
      c.font = `400 9px ${FONT}`;
      c.textAlign = "left";
      c.fillText(m.time, bx + 12, by + 14);
      c.fillStyle = C.text;
      c.font = `400 14px ${FONT}`;
      c.textAlign = "right";
      let ty = by + 32;
      for (const l of lines) {
        c.fillText(l, bx + bw - 12, ty);
        ty += 18;
      }
    }
  }

  // ---------- per-frame ----------
  function draw() {
    tick++;
    if (tick % (CFG.FPS / 2) === 0) {
      rescanSinks();
      scanAudio();
    }
    const t = toolbarState();
    const sig =
      screenId +
      "|" +
      camList.map((s) => s.stream.id).join(",") +
      "|" +
      [t.mic, t.cam, t.screen, t.spk, t.rec, t.micHidden, t.camHidden, t.screenHidden].join(",");
    if (dirty || sig !== lastSig) {
      buildChrome();
      dirty = false;
      lastSig = sig;
    }
    ctx.drawImage(chrome, 0, 0);

    const { W, H } = CFG,
      sideX = W - SIDE_W;

    // screen video (contained, like object-fit:contain)
    const sv = screenId ? sinks.get(screenId)?.el : null;
    if (sv?.videoWidth) {
      const r = { x: PAD, y: HEADER + PAD, w: sideX - 2 * PAD, h: H - HEADER - 2 * PAD };
      drawContain(ctx, sv, r);
    }

    // cam tiles
    if (camList.length) {
      const cols = 2,
        tileW = (SIDE_W - 24) / cols,
        tileH = (tileW * 3) / 4;
      camList.forEach((s, i) => {
        const cx = sideX + 8 + (i % cols) * (tileW + 8);
        const cy = HEADER + 8 + Math.floor(i / cols) * (tileH + 8);
        if (s.el.videoWidth) {
          ctx.save();
          rr(ctx, cx, cy, tileW, tileH, 8);
          ctx.clip();
          drawCover(ctx, s.el, { x: cx, y: cy, w: tileW, h: tileH });
          ctx.restore();
        }
      });
    }

    // blinking record dot (matches rec-blink keyframes)
    if (t.rec) {
      const pulse = 0.2 + 0.8 * (0.5 + 0.5 * Math.sin(performance.now() / 159));
      const g = (id) => document.getElementById(id);
      const btn = g("btn-record");
      if (btn && !btn.hidden) {
        // recompute its toolbar slot: it's the leftmost visible icon
        const items = [
          "spk",
          ...(t.micHidden ? [] : ["mic"]),
          ...(t.camHidden ? [] : ["cam"]),
          ...(t.screenHidden ? [] : ["screen"]),
          ...(t.recHidden ? [] : ["rec"]),
        ];
        const idx = items.indexOf("rec");
        const gap = 44,
          total = (items.length - 1) * gap;
        const x = W / 2 + total / 2 - idx * gap;
        ctx.save();
        ctx.globalAlpha = pulse;
        ctx.translate(x - 10, HEADER / 2 - 10);
        ctx.scale(20 / 16, 20 / 16);
        ctx.fillStyle = C.red;
        ctx.beginPath();
        ctx.arc(8, 8, 6, 0, 7);
        ctx.fill();
        ctx.restore();
      }
    }

    vTrack?.requestFrame?.();
  }

  // ---------- lifecycle (identical to your working version) ----------
  function start() {
    if (rec || stopping) return;
    if (!joined) return notify("هنوز به اتاق وصل نشده‌اید");
    if (!MIME) return notify("مرورگر شما ضبط ویدیو را پشتیبانی نمی‌کند");

    canvas = document.createElement("canvas");
    canvas.width = CFG.W;
    canvas.height = CFG.H;
    ctx = canvas.getContext("2d", { alpha: false });
    chrome = document.createElement("canvas");
    chrome.width = CFG.W;
    chrome.height = CFG.H;
    cctx = chrome.getContext("2d", { alpha: false });

    rescanSinks();
    ac = new AudioContext();
    ac.resume();
    mixDest = ac.createMediaStreamDestination();
    sources = new Map();
    scanAudio();

    const vs = canvas.captureStream(CFG.FPS);
    vTrack = vs.getVideoTracks()[0];
    const mixed = new MediaStream([...vs.getVideoTracks(), ...mixDest.stream.getAudioTracks()]);
    chunks = [];
    startedAt = Date.now();
    tick = 0;
    dirty = true;
    lastSig = "";
    rec = new MediaRecorder(mixed, {
      mimeType: MIME,
      videoBitsPerSecond: CFG.VIDEO_BPS,
      audioBitsPerSecond: CFG.AUDIO_BPS,
    });
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = finish;
    rec.start(5000);

    mo = new MutationObserver(() => {
      dirty = true;
    });
    mo.observe(chatLog, { childList: true });
    mo.observe(document.getElementById("room-users-list"), { childList: true });
    document.fonts?.ready.then(() => {
      dirty = true;
    });

    timer = new Worker(timerURL);
    timer.onmessage = draw;
    timer.postMessage("start");
    draw();

    setRecording(true);
    notify("ضبط کلاس شروع شد");
  }

  function stop() {
    if (stopping) return stopping;
    if (!rec) return Promise.resolve();
    stopping = new Promise((res) => {
      resolveStop = res;
      rec.stop();
    });
    return stopping;
  }

  async function finish() {
    timer?.terminate();
    timer = null;
    mo?.disconnect();
    mo = null;
    vTrack?.stop();
    vTrack = null;
    for (const src of sources.values()) src.disconnect();
    sources.clear();
    for (const s of sinks.values()) {
      s.el.pause();
      s.el.srcObject = null;
      s.el.remove();
    }
    sinks.clear();
    camList = [];
    screenId = null;
    ac?.close();
    ac = null;
    const r = rec;
    rec = null;
    setRecording(false);
    const blob = new Blob(chunks, { type: r.mimeType || MIME });
    chunks = [];
    await upload(blob);
    resolveStop?.();
    resolveStop = null;
    stopping = null;
  }

  // static/js/ui-recorder.js
  async function upload(blob) {
    const ext = blob.type.includes("mp4") ? "mp4" : "webm";
    const name = `${group}-${new Date(startedAt).toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${ext}`;
    const fd = new FormData();
    fd.append("file", blob, name);
    try {
      const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
      const resp = await fetch(`/r/${group}/recording/upload/`, {
        method: "POST",
        headers: { "X-CSRFToken": csrf },
        body: fd,
      });
      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(`${resp.status}: ${errJson.error || "unknown"}`);
      }
      
      const data = await resp.json();
      notify("فایل ضبط ذخیره شد");

      // --- NEW: Instantly show the link in chat ---
      if (data.url) {
        const msg = `🎥 ضبط کلاس به پایان رسید. لینک دانلود: ${data.url}`;
        const chatCsrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
        
        // 1. Save to database (so it persists on reload)
        fetch(`/r/${group}/chat/send/`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRFToken": chatCsrf },
          body: JSON.stringify({ text: msg, to_key: "", to_name: "" }),
        }).catch(() => {});

        // 2. Broadcast via WebSocket (so OTHER users see it instantly)
        if (typeof sc !== 'undefined' && typeof sc.chat === 'function') {
          sc.chat("", "", msg);
        }

        // 3. Render locally for YOU (so you see it instantly without waiting for echo)
        if (typeof addChat === 'function') {
          addChat({
            text: msg,
            time: Date.now(),
            mine: true,
            priv: false,
          });
        }
      }
    } catch (err) {
      console.error("recording upload failed:", err);
      
      // Better error message for 413
      if (err.message.includes("413")) {
        notify("حجم فایل ضبط بیش از حد مجاز سرور است");
      } else {
        notify(`ذخیره ناموفق: ${err.message}`);
      }

      // Fallback download
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); 
      a.download = name; 
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    }
  }

  function toggle() {
    if (!allowRecording) return notify("مجوز ضبط اتاق فعال نشده است");
    if (!joined || !(canRecord || canOp)) return;
    rec ? stop() : start();
  }

  window.addEventListener("beforeunload", (e) => {
    if (rec) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  return {
    start,
    stop,
    toggle,
    get active() {
      return !!rec;
    },
  };
})();
