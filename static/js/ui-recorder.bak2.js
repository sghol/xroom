// static/js/ui-recorder.js
// Records THE APP, not the screen. No picker, no permission prompt.
//
// Two layers are drawn onto a hidden canvas, and that canvas is recorded:
//   1. a "snapshot" of the whole .room (toolbar, users, chat, layout, icons,
//      text) rasterized from the DOM through an SVG <foreignObject>; it is
//      refreshed whenever the DOM changes;
//   2. the live media on top: cams, screen shares, PDF pages, presented
//      images/videos, whiteboard canvases, drawn every frame.
// We never capture the real screen, so switching tab / window / workspace
// cannot produce black frames. Works in Chrome, Edge, Firefox and Safari.
// Mark anything you do NOT want in the recording with data-norec.
// Globals from session.js: joined, canOp, canRecord, allowRecording, group,
// notify, setRecording, fmtSize, micStream.

const UIRecorder = (() => {
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const faDigits = (s) => String(s).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[d]);

  const MAX_W = 1920; // output width cap for the "high" quality

  // maxW: 0 = native tab resolution (sharpest text). bpp = bits/pixel/frame target.
  const QUALITIES = {
    small:    { label: "کم‌حجم", hint: "کوچک · ۱۰fps",      maxW: 960,  fps: 10, bpp: 0.045, minV: 400_000,   a: 40_000 },
    balanced: { label: "متعادل", hint: "۱۲۸۰ عرض · ۱۵fps",  maxW: 1280, fps: 15, bpp: 0.075, minV: 900_000,   a: 56_000 },
    high:     { label: "بالا",   hint: "وضوح کامل · ۱۵fps", maxW: 0,    fps: 15, bpp: 0.140, minV: 2_500_000, a: 96_000 },
  };
  const V_MAX = 6_000_000;

  const QKEY = `xroom:recq:${group}`;
  let qualityKey = (() => {
    try {
      const s = localStorage.getItem(QKEY);
      return QUALITIES[s] ? s : "high";
    } catch {
      return "high";
    }
  })();

  const MIME = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"].find(
    (t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t),
  );

  function estimate(k) {
    const q = QUALITIES[k] || QUALITIES.high;
    const dpr = window.devicePixelRatio || 1;
    let w = Math.round(window.innerWidth * dpr);
    let h = Math.round(window.innerHeight * dpr);
    const cap = q.maxW || MAX_W;
    if (w > cap) {
      h = Math.round((h * cap) / w);
      w = cap;
    }
    const v = clamp(Math.round(w * h * q.fps * q.bpp), q.minV, V_MAX);
    return { w, h, fps: q.fps, vbps: v, mbPerHour: Math.round(((v + q.a) / 8) * 3600 / 1e6) };
  }
  const hourlyMB = (k) => estimate(k).mbPerHour;

  let rec = null, chunks = [], bytes = 0, startedAt = 0;
  let stopping = null, resolveStop = null;
  let ac = null, mixDest = null;
  let cvs = null, ctx2d = null, vtrack = null, ticker = null, drawing = false;
  let nodes = new Map(), captured = new Map();
  let audioTimer = null, hudTimer = null, hud = null;
  let captureInfo = null;

  // ---------------- audio: everything the operator hears ----------------
  function wantedAudio() {
    const want = new Map();
    document.querySelectorAll("audio, video").forEach((el) => {
      if (el.id && el.id.startsWith("v-local")) return; // my own muted previews
      const s = el.srcObject;
      if (s && s.active && s.getAudioTracks().length) want.set(s.id, s);
    });
    const ms = micStream?.stream;
    if (ms && ms.active && ms.getAudioTracks().length) want.set(ms.id, ms);

    for (const [el, cs] of [...captured]) {
      if (!el.isConnected) {
        try { cs.getTracks().forEach((t) => t.stop()); } catch {}
        captured.delete(el);
      }
    }
    // presented video/audio files play from src, not srcObject
    document
      .querySelectorAll(".presentation-content video, .presentation-content audio")
      .forEach((el) => {
        if (el.srcObject || el.muted || !el.currentSrc) return;
        let cs = captured.get(el);
        if (!cs) {
          const fn = el.captureStream || el.mozCaptureStream;
          if (typeof fn !== "function") return;
          try { cs = fn.call(el); } catch { return; }
          captured.set(el, cs);
        }
        if (cs.getAudioTracks().length) want.set(cs.id, cs);
      });
    return want;
  }

  function scanAudio() {
    if (!ac || !mixDest) return;
    const want = wantedAudio();
    for (const [id, s] of want) {
      if (nodes.has(id)) continue;
      try {
        const n = ac.createMediaStreamSource(s);
        n.connect(mixDest); // never to ac.destination → no local echo
        nodes.set(id, n);
      } catch {}
    }
    for (const [id, n] of [...nodes]) {
      if (!want.has(id)) {
        try { n.disconnect(); } catch {}
        nodes.delete(id);
      }
    }
  }

  // ---------------- live indicator in the toolbar ----------------
  function showHud() {
    if (hud) return;
    hud = document.createElement("span");
    hud.className = "rec-hud";
    hud.setAttribute("data-norec", "");
    hud.innerHTML =
      '<i class="rec-hud-dot"></i><b class="rec-hud-t">۰۰:۰۰</b>' +
      '<span class="rec-hud-s">۰ B</span><span class="rec-hud-r"></span>';
    (document.querySelector(".room-toolbar") || document.body).appendChild(hud);
    tickHud();
  }

  function tickHud() {
    if (!hud) return;
    const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const mm = String(Math.floor(sec / 60)).padStart(2, "0");
    const ss = String(sec % 60).padStart(2, "0");
    hud.querySelector(".rec-hud-t").textContent = faDigits(`${mm}:${ss}`);
    hud.querySelector(".rec-hud-s").textContent = faDigits(fmtSize(bytes));
    const real = sec > 3 ? (bytes * 8) / sec / 1e6 : 0;
    hud.querySelector(".rec-hud-r").textContent = real ? `${real.toFixed(1)}Mb/s` : "";
    if (captureInfo) {
      hud.title =
        `${captureInfo.w}×${captureInfo.h} @ ${Math.round(captureInfo.fps)}fps\n` +
        `target ${(captureInfo.vbps / 1e6).toFixed(2)} Mb/s · ${MIME}`;
    }
  }

  // ---------------- compositor ----------------
  const ROOT = ".room";
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "AUDIO", "IFRAME"]);
  const MEDIA_TAGS = new Set(["VIDEO", "CANVAS", "IMG"]);
  const isClear = (c) => !c || c === "transparent" || /^rgba\(.*,\s*0\)$/.test(c);
  const cut = (a, b) => {
    const l = Math.max(a.l, b.l), t = Math.max(a.t, b.t);
    const r = Math.min(a.r, b.r), bt = Math.min(a.b, b.b);
    return r > l && bt > t ? { l, t, r, b: bt } : null;
  };
  const rect = (r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });

  let snapImg = null, snapW = 0, snapH = 0;
  let snapBusy = false, snapDirty = true, snapOK = true, snapChecked = false, lastSnap = 0;
  let fontCss = null, fontPromise = null, mo = null;
  const markDirty = () => { snapDirty = true; };

  // ---- fonts: an SVG image cannot load web fonts, so embed them ----
  const toDataUrl = (blob) =>
    new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = rej;
      fr.readAsDataURL(blob);
    });
  async function inlineFontRule(text, base) {
    for (const m of [...text.matchAll(/url\((['"]?)(.*?)\1\)/g)]) {
      if (m[2].startsWith("data:")) continue;
      try {
        const blob = await (await fetch(new URL(m[2], base).href)).blob();
        text = text.replace(m[0], `url(${await toDataUrl(blob)})`);
      } catch {}
    }
    return text;
  }
  async function collectFontCss() {
    const jobs = [];
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const r of rules) {
        if (r.type === CSSRule.FONT_FACE_RULE)
          jobs.push(inlineFontRule(r.cssText, sheet.href || location.href));
      }
    }
    return (await Promise.all(jobs)).join("\n");
  }

  // ---- DOM → styled clone (media become empty placeholders) ----
  function copyStyle(cs, node) {
    let css = "";
    for (let i = 0; i < cs.length; i++) {
      const p = cs[i];
      if (p.startsWith("animation") || p.startsWith("transition")) continue;
      css += `${p}:${cs.getPropertyValue(p)};`;
    }
    node.setAttribute("style", css);
  }

  // scrolled containers: shift children by the scroll offset
  function shift(k, ncs, sl, st) {
    const num = (v) => parseFloat(v) || 0;
    if (ncs.position === "absolute" || ncs.position === "fixed") {
      if (ncs.top !== "auto") k.style.top = num(ncs.top) - st + "px";
      if (ncs.left !== "auto") k.style.left = num(ncs.left) - sl + "px";
    } else {
      k.style.position = "relative";
      k.style.right = "auto";
      k.style.bottom = "auto";
      k.style.top = num(ncs.top) - st + "px";
      k.style.left = num(ncs.left) - sl + "px";
    }
  }

  function cloneTree(el, clip) {
    if (SKIP_TAGS.has(el.tagName) || el.hasAttribute("data-norec")) return null;
    const cs = getComputedStyle(el);
    if (cs.display === "none") return null;

    if (MEDIA_TAGS.has(el.tagName)) {
      // not cloned (would start loading again); the live layer draws it
      const d = document.createElement("div");
      copyStyle(cs, d);
      d.style.display = cs.display === "inline" ? "inline-block" : cs.display;
      d.style.visibility = "hidden";
      return d;
    }

    const c = el.cloneNode(false);
    copyStyle(cs, c);
    if (el.tagName === "INPUT") { c.setAttribute("value", el.value); return c; }
    if (el.tagName === "TEXTAREA") { c.textContent = el.value; return c; }

    let cc = clip;
    if (cs.display !== "contents") {
      const r = el.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) {
        const vis = cut(clip, rect(r));
        if (!vis) return c; // off-screen: keep its box, skip its insides
        if (cs.overflowX !== "visible" || cs.overflowY !== "visible") cc = vis;
      }
    }
    const sl = el.scrollLeft, st = el.scrollTop;
    const scrolled = (sl || st) && cc !== clip;
    for (const n of el.childNodes) {
      if (n.nodeType === 3) { c.appendChild(n.cloneNode(false)); continue; }
      if (n.nodeType !== 1) continue;
      const k = cloneTree(n, cc);
      if (!k) continue;
      if (scrolled) shift(k, getComputedStyle(n), sl, st);
      c.appendChild(k);
    }
    return c;
  }

  async function snapshot() {
    if (snapBusy || !snapOK) return;
    const root = document.querySelector(ROOT);
    if (!root) return;
    snapBusy = true;
    snapDirty = false;
    lastSnap = performance.now();
    try {
      if (fontCss === null) fontCss = "";
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const rr = root.getBoundingClientRect();
      const rc = cloneTree(root, { l: 0, t: 0, r: vw, b: vh });
      if (!rc) return;
      rc.style.position = "absolute";
      rc.style.left = rr.left + "px";
      rc.style.top = rr.top + "px";
      rc.style.margin = "0";
      const wrap = document.createElement("div");
      const pageBg = getComputedStyle(document.body).backgroundColor;
      wrap.style.cssText =
        `position:relative;width:${vw}px;height:${vh}px;overflow:hidden;` +
        `background:${isClear(pageBg) ? "#111" : pageBg}`;
      wrap.appendChild(rc);

      const xhtml = new XMLSerializer().serializeToString(wrap);
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}">` +
        `<defs><style><![CDATA[${fontCss}]]></style></defs>` +
        `<foreignObject x="0" y="0" width="${vw}" height="${vh}">${xhtml}</foreignObject></svg>`;
      const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
      const img = new Image();
      try {
        await new Promise((res, rej) => {
          img.onload = res;
          img.onerror = () => rej(new Error("snapshot image failed to load"));
          img.src = url;
        });
      } finally {
        URL.revokeObjectURL(url);
      }

      if (!snapChecked) {
        // some browsers taint the canvas after drawing a foreignObject image,
        // which would make the whole recording black: detect it once.
        snapChecked = true;
        const t = document.createElement("canvas");
        t.width = t.height = 2;
        const tc = t.getContext("2d");
        tc.drawImage(img, 0, 0, 2, 2);
        try { tc.getImageData(0, 0, 1, 1); } catch (err) {
          snapOK = false;
          console.warn("[recorder] DOM snapshots taint the canvas here; recording media only", err);
          return;
        }
      }
      snapImg = img;
      snapW = vw;
      snapH = vh;
    } catch (err) {
      console.warn("[recorder] snapshot failed:", err);
    } finally {
      snapBusy = false;
    }
  }

  // ---- live layer ----
  // where a media element's pixels land inside its box (object-fit)
  function fitted(r, sw, sh, fit) {
    const rw = r.width, rh = r.height;
    if (!sw || !sh || fit === "fill" || !fit) return [r.left, r.top, rw, rh];
    let k = fit === "cover" ? Math.max(rw / sw, rh / sh) : Math.min(rw / sw, rh / sh);
    if (fit === "none") k = 1;
    if (fit === "scale-down") k = Math.min(1, Math.min(rw / sw, rh / sh));
    const w = sw * k, h = sh * k;
    return [r.left + (rw - w) / 2, r.top + (rh - h) / 2, w, h];
  }

  function drawLive(el, vw, vh, root) {
    if (el.closest("[data-norec]")) return;
    if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true })) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    let clip = { l: 0, t: 0, r: vw, b: vh };
    for (let p = el.parentElement; p; p = p.parentElement) {
      const pcs = getComputedStyle(p);
      if (pcs.overflowX !== "visible" || pcs.overflowY !== "visible") {
        clip = cut(clip, rect(p.getBoundingClientRect()));
        if (!clip) return;
      }
      if (p === root) break;
    }
    let sw = 0, sh = 0;
    if (el.tagName === "VIDEO") {
      if (el.readyState < 2) return;
      sw = el.videoWidth; sh = el.videoHeight;
    } else if (el.tagName === "IMG") {
      if (!el.complete) return;
      sw = el.naturalWidth; sh = el.naturalHeight;
    } else {
      sw = el.width; sh = el.height;
    }
    if (!sw || !sh) return;
    const vis = cut(clip, rect(r));
    if (!vis) return;
    const fit = el.tagName === "CANVAS" ? "fill" : getComputedStyle(el).objectFit;
    const [x, y, w, h] = fitted(r, sw, sh, fit);
    ctx2d.save();
    ctx2d.beginPath();
    ctx2d.rect(vis.l, vis.t, vis.r - vis.l, vis.b - vis.t);
    ctx2d.clip();
    try { ctx2d.drawImage(el, x, y, w, h); } catch {}
    ctx2d.restore();
  }

  function drawFrame() {
    if (!ctx2d || drawing) return;
    drawing = true;
    try {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const s = Math.min(cvs.width / vw, cvs.height / vh);
      const ox = (cvs.width - vw * s) / 2, oy = (cvs.height - vh * s) / 2;
      ctx2d.setTransform(1, 0, 0, 1, 0, 0);
      ctx2d.globalAlpha = 1;
      const pageBg = getComputedStyle(document.body).backgroundColor;
      ctx2d.fillStyle = isClear(pageBg) ? "#111" : pageBg;
      ctx2d.fillRect(0, 0, cvs.width, cvs.height);
      ctx2d.setTransform(s, 0, 0, s, ox, oy);

      // layer 1: everything that is text, icons, panels
      const now = performance.now();
      if (!snapBusy && snapOK && ((snapDirty && now - lastSnap > 250) || now - lastSnap > 1500))
        snapshot();
      if (snapImg) ctx2d.drawImage(snapImg, 0, 0, snapW, snapH);

      // layer 2: live video / canvas / images on top
      const root = document.querySelector(ROOT);
      if (root) for (const el of root.querySelectorAll("video, canvas, img")) drawLive(el, vw, vh, root);

      vtrack?.requestFrame?.();
    } catch (err) {
      console.warn("[recorder] draw error:", err);
    } finally {
      drawing = false;
    }
  }

  // A Worker timer keeps ticking when the tab is in the background;
  // requestAnimationFrame and main-thread timers do not.
  function startTicker(fps) {
    const ms = Math.round(1000 / fps);
    try {
      const src = "let t;onmessage=e=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}";
      const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const w = new Worker(url);
      URL.revokeObjectURL(url);
      w.onmessage = drawFrame;
      w.postMessage(ms);
      ticker = { stop: () => { w.postMessage(0); w.terminate(); } };
    } catch {
      const id = setInterval(drawFrame, ms); // e.g. CSP blocks blob workers
      ticker = { stop: () => clearInterval(id) };
    }
  }

  // ---------------- lifecycle ----------------
  async function start() {
    if (rec || stopping) return;
    if (!joined) return notify("هنوز به اتاق وصل نشده‌اید");
    if (!MIME) return notify("مرورگر شما ضبط ویدیو را پشتیبانی نمی‌کند");
    const q = QUALITIES[qualityKey];
    const e = estimate(qualityKey);
    const w = e.w - (e.w % 2), h = e.h - (e.h % 2);
    const fps = q.fps;
    const vbps = e.vbps;

    cvs = document.createElement("canvas");
    cvs.width = w;
    cvs.height = h;
    ctx2d = cvs.getContext("2d", { alpha: false });
    // fps 0 + requestFrame() = one frame per tick, even if nothing changed
    let vstream = cvs.captureStream(0);
    vtrack = vstream.getVideoTracks()[0];
    if (!vtrack || typeof vtrack.requestFrame !== "function") {
      vstream = cvs.captureStream(fps);
      vtrack = vstream.getVideoTracks()[0];
    }
    captureInfo = { w, h, fps, vbps };
    console.info(
      `[recorder] ${qualityKey}: ${w}×${h} @ ${fps}fps, target ${(vbps / 1e6).toFixed(2)} Mb/s, ${MIME}`,
    );
    if (fontCss === null) {
      fontPromise ||= collectFontCss().then((c) => (fontCss = c)).catch(() => (fontCss = ""));
      await Promise.race([fontPromise, new Promise((r) => setTimeout(r, 3000))]);
    }
    snapImg = null; snapOK = true; snapChecked = false; snapDirty = true; lastSnap = 0;
    const roomEl = document.querySelector(ROOT);
    if (roomEl) {
      mo = new MutationObserver(markDirty);
      mo.observe(roomEl, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    window.addEventListener("resize", markDirty);
    document.addEventListener("scroll", markDirty, true);
    document.addEventListener("input", markDirty, true);
    drawFrame();

    ac = new AudioContext();
    ac.resume();
    mixDest = ac.createMediaStreamDestination();
    mixDest.channelCount = 1;
    nodes = new Map();
    captured = new Map();
    scanAudio();
    audioTimer = setInterval(scanAudio, 1000);

    const mixed = new MediaStream([vtrack, ...mixDest.stream.getAudioTracks()]);
    chunks = [];
    bytes = 0;
    startedAt = Date.now();

    rec = new MediaRecorder(mixed, {
      mimeType: MIME,
      videoBitsPerSecond: vbps,
      audioBitsPerSecond: q.a,
    });
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) {
        chunks.push(e.data);
        bytes += e.data.size;
      }
    };
    rec.onerror = (e) => {
      console.error("recorder error:", e);
      notify("خطا در ضبط کلاس");
      stop();
    };
    rec.onstop = finish;
    rec.start(5000);
    startTicker(fps);

    document.body.classList.add("xroom-recording");
    showHud();
    hudTimer = setInterval(tickHud, 500);
    setRecording(true);
    notify(`ضبط شروع شد — ${q.label} (${w}×${h})`, "success");
  }

  function stop() {
    if (stopping) return stopping;
    if (!rec) return Promise.resolve();
    stopping = new Promise((res) => {
      resolveStop = res;
      try { rec.stop(); } catch { finish(); }
    });
    return stopping;
  }

  async function finish() {
    clearInterval(audioTimer); audioTimer = null;
    clearInterval(hudTimer); hudTimer = null;
    ticker?.stop(); ticker = null;
    mo?.disconnect(); mo = null;
    window.removeEventListener("resize", markDirty);
    document.removeEventListener("scroll", markDirty, true);
    document.removeEventListener("input", markDirty, true);
    snapImg = null;
    try { vtrack?.stop(); } catch {}
    vtrack = null; ctx2d = null; cvs = null;
    for (const n of nodes.values()) { try { n.disconnect(); } catch {} }
    nodes.clear();
    for (const cs of captured.values()) {
      try { cs.getTracks().forEach((t) => t.stop()); } catch {}
    }
    captured.clear();
    try { await ac?.close(); } catch {}
    ac = null;
    mixDest = null;
    hud?.remove();
    hud = null;
    captureInfo = null;
    document.body.classList.remove("xroom-recording");

    const r = rec;
    rec = null;
    setRecording(false);

    const blob = new Blob(chunks, { type: r?.mimeType || MIME });
    chunks = [];
    bytes = 0;
    if (blob.size) await upload(blob);
    else {
      console.error("[recorder] recording produced 0 bytes");
      notify("ضبط خالی بود؛ فایلی ذخیره نشد", "error");
    }

    resolveStop?.();
    resolveStop = null;
    stopping = null;
  }

  async function upload(blob) {
    const ext = blob.type.includes("mp4") ? "mp4" : "webm";
    const name = `${group}-${new Date(startedAt).toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${ext}`;
    const fd = new FormData();
    fd.append("file", blob, name);
    notify(`در حال ذخیره فایل ضبط (${fmtSize(blob.size)})…`, "info");
    try {
      const csrf = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
      const resp = await fetch(`/r/${group}/recording/upload/`, {
        method: "POST",
        headers: { "X-CSRFToken": csrf },
        body: fd,
      });
      if (!resp.ok) {
        const j = await resp.json().catch(() => ({}));
        throw new Error(`${resp.status}: ${j.error || "unknown"}`);
      }
      notify(`فایل ضبط ذخیره شد (${fmtSize(blob.size)})`, "success");
    } catch (err) {
      console.error("recording upload failed:", err);
      notify(
        String(err.message).includes("413")
          ? "حجم فایل بیش از حد مجاز سرور است — دانلود محلی انجام می‌شود"
          : `ذخیره ناموفق: ${err.message}`,
      );
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    }
  }

  function setQuality(k) {
    if (!QUALITIES[k]) return false;
    if (rec) {
      notify("در حال ضبط است؛ ابتدا ضبط را متوقف کنید");
      return false;
    }
    qualityKey = k;
    try { localStorage.setItem(QKEY, k); } catch {}
    return true;
  }

  function toggle() {
    if (!allowRecording) return notify("مجوز ضبط اتاق فعال نشده است");
    if (!joined || !(canRecord || canOp)) return;
    rec ? stop() : start();
  }

  window.addEventListener("beforeunload", (e) => {
    if (rec) { e.preventDefault(); e.returnValue = ""; }
  });

  return {
    start, stop, toggle, setQuality, estimate, hourlyMB,
    QUALITIES,
    get quality() { return qualityKey; },
    get active() { return !!rec; },
    get bytes() { return bytes; },
    get supported() { return !!(MIME && HTMLCanvasElement.prototype.captureStream); },
    info: () => captureInfo,
  };
})();
