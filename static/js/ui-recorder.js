// static/js/ui-recorder.js
// Recording runs on the SERVER: a bot joins this room like a hidden presenter
// and films the real page. This file is only the remote control
// (start / stop / status) plus the little timer in the toolbar.
// Because nothing is recorded in this browser, the operator can switch
// tab/window, reload, or even close the page and the recording continues.
// Globals from session.js: joined, canOp, canRecord, allowRecording, group,
// notify, setRecording.

const UIRecorder = (() => {
  const faDigits = (s) => String(s).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[d]);
  const api = (p) => `/r/${group}/recording/${p}/`;
  const csrf = () => document.cookie.match(/csrftoken=([^;]+)/)?.[1] || "";

  let job = null; // last status from the server
  let skew = 0; // serverTime - clientTime, ms (so the timer ignores clock drift)
  let busy = false;
  let seenActive = 0; // job id we saw running in THIS page (for end-of-job toasts)
  let hud = null, hudTimer = null, pollTimer = null;

  const running = (s) => s === "starting" || s === "recording";
  const live = (s) => running(s) || s === "stopping";

  async function call(path, method = "GET") {
    const opts = { method, credentials: "same-origin" };
    if (method === "POST") opts.headers = { "X-CSRFToken": csrf() };
    const r = await fetch(api(path), opts);
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, j };
  }

  // ---------------- toolbar timer ----------------
  function showHud() {
    if (hud) return;
    hud = document.createElement("span");
    hud.className = "rec-hud";
    hud.setAttribute("data-norec", "");
    hud.innerHTML = '<i class="rec-hud-dot"></i><b class="rec-hud-t"></b>';
    (document.querySelector(".room-toolbar") || document.body).appendChild(hud);
    hudTimer = setInterval(tickHud, 500);
    tickHud();
  }

  function hideHud() {
    clearInterval(hudTimer);
    hudTimer = null;
    hud?.remove();
    hud = null;
  }

  function tickHud() {
    if (!hud || !job) return;
    const t = hud.querySelector(".rec-hud-t");
    if (job.state === "starting") t.textContent = "در حال آماده‌سازی…";
    else if (job.state === "stopping") t.textContent = "در حال ذخیره…";
    else if (job.started_at) {
      const sec = Math.max(0, Math.floor((Date.now() + skew) / 1000 - job.started_at));
      const mm = String(Math.floor(sec / 60)).padStart(2, "0");
      const ss = String(sec % 60).padStart(2, "0");
      t.textContent = faDigits(`${mm}:${ss}`);
    }
  }

  // ---------------- state from the server ----------------
  function apply(j) {
    const prev = job;
    job = j;
    skew = (j.now || Date.now() / 1000) * 1000 - Date.now();

    setRecording(running(j.state));
    if (live(j.state)) {
      seenActive = j.job_id;
      showHud();
      tickHud();
    } else hideHud();

    if (prev && prev.state !== j.state) {
      if (j.state === "recording") notify("ضبط شروع شد", "success");
      if (seenActive === j.job_id && !live(j.state)) {
        if (j.state === "done" && j.saved) notify("فایل ضبط ذخیره شد", "success");
        else if (j.state === "failed") {
          console.error("[recorder] failed:", j.error);
          notify("ضبط ناموفق بود", "error");
        }
        seenActive = 0;
      }
    }
  }

  async function poll() {
    clearTimeout(pollTimer);
    if (allowRecording && joined && (canRecord || canOp)) {
      try {
        const { ok, j } = await call("status");
        if (ok) apply(j);
      } catch {}
    }
    const fast = job && (job.state === "starting" || job.state === "stopping");
    pollTimer = setTimeout(poll, fast ? 1500 : 4000);
  }

  // ---------------- button ----------------
  async function toggle() {
    if (!allowRecording) return notify("مجوز ضبط اتاق فعال نشده است");
    if (!joined || !(canRecord || canOp)) return;
    if (busy) return;
    if (job?.state === "stopping") return notify("در حال ذخیره فایل ضبط…", "info");

    const wantStop = job && running(job.state);
    busy = true;
    try {
      if (!wantStop) notify("در حال آماده‌سازی ضبط…", "info");
      const { ok, j } = await call(wantStop ? "stop" : "start", "POST");
      if (ok && j.state) apply(j);
      else {
        notify(j.message || "خطا در ضبط کلاس", "error");
        poll();
      }
    } catch (err) {
      console.error("[recorder]", err);
      notify("ارتباط با سرور برقرار نشد", "error");
    } finally {
      busy = false;
    }
  }

  poll();

  return {
    toggle,
    // leaving the room does NOT stop the recording (it is on the server)
    stop: () => Promise.resolve(),
    get active() { return !!job && running(job.state); },
  };
})();
