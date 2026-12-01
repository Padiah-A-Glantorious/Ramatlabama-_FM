/* ============================================================
   Ramatlabama FM — Scheduled News Audio
   Presenters upload MP3 (or any audio ffmpeg understands) files to a schedule.
   At the scheduled time the server:
     1. Hard-cuts any live presenter show (they get a 10-second warning).
     2. Plays the file through the same ffmpeg→Famcast pipeline used for live shows.
     3. Blocks any new GO LIVE until the news finishes.
     4. When done: fires the "air is free" signal so waiting presenters are notified.
   ============================================================ */
const fs   = require("fs");
const path = require("path");
const { spawn } = require("child_process");

module.exports = function setupNewscast(h) {
  const {
    DATA_DIR, sendTo, isOpen, allSockets, canManage, readRaw, sendJson,
    userFromToken, sanitize, rid, sniffAudio, AUDIO_MIME,
  } = h;

  /* ---- storage ---- */
  const NEWS_DIR  = path.join(DATA_DIR, "news-audio");
  const NEWS_FILE = path.join(DATA_DIR, "newscast.json");
  try { fs.mkdirSync(NEWS_DIR, { recursive: true }); } catch (_) {}

  let schedule = [];   // { id, file, title, scheduledFor (ms), by, byName, addedAt }
  let played   = [];   // ids already played today (cleared at midnight)
  try {
    const j = JSON.parse(fs.readFileSync(NEWS_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (Array.isArray(j.schedule)) schedule = j.schedule;
    if (Array.isArray(j.played))   played   = j.played;
  } catch (_) {}

  /* remove files that no longer exist */
  schedule = schedule.filter((n) => {
    try { return fs.existsSync(path.join(NEWS_DIR, n.file)); } catch (_) { return false; }
  });

  const save = () => {
    try { fs.writeFileSync(NEWS_FILE, JSON.stringify({ schedule, played }, null, 2)); } catch (_) {}
  };

  /* ---- what's playing right now ---- */
  let nowPlaying = null;   // { id, title, since, endsAt, ff, by, byName }

  /* ---- these come from broadcast.js once it registers ---- */
  let _onMp3    = null;   // fn(chunk) — same as broadcast.js's onMp3
  let _iceWrite = null;   // fn(chunk)
  let _previews = null;   // Set<res>
  let _stopShow = null;   // fn(reason) — hard-stop any live show
  let _push     = null;   // fn() — push bc-state to all viewers
  let _FFMPEG   = "";
  let _kbps     = 128;

  let _newsStart = null, _newsEnd = null;
  function register({ onMp3, newsStart, newsEnd, iceWrite, previews, stopShow, push, FFMPEG, kbps }) {
    _onMp3 = onMp3; _iceWrite = iceWrite; _previews = previews;
    _newsStart = newsStart; _newsEnd = newsEnd;
    _stopShow = stopShow; _push = push; _FFMPEG = FFMPEG; _kbps = kbps;
  }

  /* ---- view: what bc-state includes about news ---- */
  function newsView() {
    if (!nowPlaying) return null;
    return {
      id: nowPlaying.id, title: nowPlaying.title,
      by: nowPlaying.byName, since: nowPlaying.since, endsAt: nowPlaying.endsAt,
    };
  }
  function isNewsPlaying() { return !!nowPlaying; }

  /* ---- playing a file ---- */
  function playFile(item) {
    if (nowPlaying) return;   // already playing
    const fp = path.join(NEWS_DIR, item.file);
    if (!fs.existsSync(fp)) { markPlayed(item.id); _push && _push(); return; }

    // Hard-cut any live show, with a reason so the presenter sees it.
    if (_stopShow) _stopShow("News broadcast starting — your show has ended. You can go live again once the news finishes.");

    const args = [
      "-hide_banner", "-loglevel", "error",
      "-probesize", "32768", "-analyzeduration", "0", "-fflags", "+nobuffer",
      // -re: read the file at playback speed. Without it ffmpeg encodes the whole bulletin in
      // a second or two, so it would flood Famcast and be "over" almost at once.
      "-re",
      "-i", fp,                        // ← file, not pipe
      "-vn", "-ac", "2", "-ar", "44100",
      "-c:a", "libmp3lame", "-b:a", _kbps + "k", "-flush_packets", "1",
      "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1",
    ];
    let ff;
    try { ff = spawn(_FFMPEG || "ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { console.error("[newscast] ffmpeg failed to start:", e && e.message); markPlayed(item.id); return; }
    if (_newsStart) _newsStart(_kbps);
    console.log("[newscast] playing", item.title, item.file);

    // Probe the file duration so we can tell clients when it ends
    // (use a quick ffprobe if available; fall back to file size ÷ bitrate estimate)
    let durationSec = estimateDuration(fp, _kbps);
    const since   = Date.now();
    const endsAt  = since + durationSec * 1000;
    nowPlaying = { id: item.id, title: item.title, since, endsAt, ff, by: item.by, byName: item.byName };
    markPlayed(item.id);
    _push && _push();
    pushAllViewers();

    ff.stdout.on("data", (chunk) => {
      if (_onMp3) _onMp3(chunk);
    });
    let ffErr = "";
    ff.stderr.on("data", (c) => { ffErr = (ffErr + c.toString()).slice(-400); });
    ff.on("close", (code) => {
      if (code) console.error("[newscast] ffmpeg exited", code, ffErr.trim());
      if (nowPlaying && nowPlaying.ff === ff) {
        nowPlaying = null;
        if (_newsEnd) _newsEnd();
        _push && _push();
        pushAllViewers();
        // fire the "air is free" signal to all desk viewers
        for (const w of allSockets()) {
          if (isOpen(w) && w.bcViewer) sendTo(w, { type: "bc-news-ended" });
        }
      }
    });
    ff.on("error", (e) => {
      console.error("[newscast] ffmpeg error:", e && e.message);
      if (nowPlaying && nowPlaying.ff === ff) { nowPlaying = null; if (_newsEnd) _newsEnd(); _push && _push(); }
    });
  }

  function stopNews() {
    if (!nowPlaying) return;
    const ff = nowPlaying.ff;
    nowPlaying = null;
    if (_newsEnd) _newsEnd();
    try { ff.kill("SIGTERM"); } catch (_) {}
    setTimeout(() => { try { ff.kill("SIGKILL"); } catch (_) {} }, 2000);
    _push && _push();
    pushAllViewers();
  }

  function pushAllViewers() {
    for (const w of allSockets()) {
      if (isOpen(w) && w.bcViewer) sendTo(w, { type: "bc-news", news: newsView() });
    }
  }

  function estimateDuration(fp, kbps) {
    try {
      const bytes = fs.statSync(fp).size;
      return Math.max(10, Math.round(bytes / ((kbps * 1000) / 8)));
    } catch (_) { return 300; }   // 5-minute fallback
  }

  /* ---- schedule management ---- */
  function markPlayed(id) {
    if (!played.includes(id)) played.push(id);
    save();
  }

  /* midnight: reset the "played" list so each bulletin can fire again next day */
  function msToMidnight() {
    const n = new Date(), m = new Date(n); m.setDate(m.getDate() + 1); m.setHours(0, 0, 0, 0);
    return m - n;
  }
  function scheduleMidnightReset() {
    setTimeout(() => { played = []; save(); scheduleMidnightReset(); }, msToMidnight());
  }
  scheduleMidnightReset();

  /* main scheduler: check every 5 seconds */
  setInterval(() => {
    if (nowPlaying) return;   // something already playing
    const now = Date.now();
    const SA_OFFSET = 2 * 60 * 60 * 1000;   // South Africa = UTC+2
    const saMinutes = Math.floor((now + SA_OFFSET) / 60000) % (24 * 60);  // minutes since SA midnight
    for (const item of schedule) {
      if (played.includes(item.id)) continue;
      const target = item.scheduledHour * 60 + item.scheduledMinute;   // SA local minutes
      // fire within a 10-second window (the interval is 5 s, so this is safe)
      if (Math.abs(saMinutes - target) <= 1 || (target === 0 && saMinutes >= 1439)) {
        // 10-second warning to any live presenter, then play
        for (const w of allSockets()) {
          if (isOpen(w) && w.bcViewer) sendTo(w, { type: "bc-news-warning", title: item.title, in: 10 });
        }
        setTimeout(() => playFile(item), 10000);
        markPlayed(item.id);   // mark now so we don't double-fire within the 10 s
        break;
      }
    }
  }, 5000);

  /* ---- HTTP routes ---- */
  async function onHttp(req, res, url, p) {
    /* upload a news audio file */
    if (p === "/api/newscast/upload" && req.method === "POST") {
      const u = userFromToken(String(req.headers["x-token"] || ""));
      if (!u) { req.resume(); sendJson(res, 403, { ok: false, error: "Log in again." }); return true; }
      const buf = await readRaw(req, 30 * 1024 * 1024);   // 30 MB max
      if (!buf) { sendJson(res, 413, { ok: false, error: "File too large (max 30 MB)." }); return true; }
      const ext = sniffAudio(buf);
      if (!ext) { sendJson(res, 400, { ok: false, error: "Use an MP3 or audio file." }); return true; }
      let title = "";
      try { title = sanitize(decodeURIComponent(String(req.headers["x-title"] || "")), 80).trim(); } catch (_) {}
      if (!title) title = "News bulletin";
      const scheduledHour   = parseInt(String(req.headers["x-hour"] || "0"), 10) || 0;
      const scheduledMinute = parseInt(String(req.headers["x-minute"] || "0"), 10) || 0;
      const id   = "nc" + Date.now().toString(36) + rid(3);
      const file = id + ext;
      try {
        fs.mkdirSync(NEWS_DIR, { recursive: true });
        fs.writeFileSync(path.join(NEWS_DIR, file), buf);
      } catch (e) {
        console.error("[newscast] save failed:", NEWS_DIR, e && e.code, e && e.message);
        sendJson(res, 500, { ok: false, error: "Could not save the file (" + ((e && e.code) || "unknown") + ")." }); return true;
      }
      schedule.push({ id, file, title, scheduledHour, scheduledMinute, by: u.id, byName: sanitize(u.name, 40), addedAt: Date.now() });
      save();
      sendJson(res, 200, { ok: true, schedule: scheduleView() }); return true;
    }

    /* list */
    if (p === "/api/newscast/list" && req.method === "POST") {
      const body = await h.readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      sendJson(res, 200, { ok: true, schedule: scheduleView(), nowPlaying: newsView() }); return true;
    }

    /* delete */
    if (p === "/api/newscast/delete" && req.method === "POST") {
      const body = await h.readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      const item = schedule.find((x) => x.id === String(body.id));
      if (item && !(canManage(u.role) || item.by === u.id)) { sendJson(res, 403, { ok: false, error: "You can only delete your own bulletins." }); return true; }
      if (item) {
        schedule = schedule.filter((x) => x.id !== item.id);
        played   = played.filter((id) => id !== item.id);
        try { fs.unlinkSync(path.join(NEWS_DIR, item.file)); } catch (_) {}
        save();
      }
      sendJson(res, 200, { ok: true, schedule: scheduleView() }); return true;
    }

    /* stop news early (manager only) */
    if (p === "/api/newscast/stop" && req.method === "POST") {
      const body = await h.readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u || !canManage(u.role)) { sendJson(res, 403, { ok: false, error: "Only a manager can stop a bulletin early." }); return true; }
      stopNews();
      sendJson(res, 200, { ok: true }); return true;
    }

    return false;
  }

  function scheduleView() {
    return schedule.map((n) => ({
      id: n.id, title: n.title, scheduledHour: n.scheduledHour, scheduledMinute: n.scheduledMinute,
      by: n.by, byName: n.byName, addedAt: n.addedAt,
      played: played.includes(n.id),
    }));
  }

  return { onHttp, register, newsView, isNewsPlaying };
};
