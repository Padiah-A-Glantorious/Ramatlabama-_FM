/* ============================================================
   Ramatlabama FM — On Air studio: going live from the portal, and the cart wall
   ------------------------------------------------------------
   GOING LIVE
   The presenter's browser mixes everything (decks, mic, callers, carts) and records it
   (MediaRecorder, Opus/AAC). The chunks come here over the page's WebSocket as binary
   messages. ffmpeg turns them into MP3 at the chosen quality, and we send that to the
   Famcast (Icecast) server as a "source", exactly like Miradio does.
     - Famcast details come from environment variables (never from the code):
         FAMCAST_SOURCE_PASSWORD   the source password (required to really go live)
         FAMCAST_SOURCE_URL        default https://sv2.famcast.co.za:8845/stream
         FAMCAST_SOURCE_USER       default "source"
       Without a password the studio runs in PREVIEW: staff can listen on
       /api/broadcast/listen, nothing reaches Famcast. That is how it's tested locally.
     - One presenter is live at a time. Managers may take over.
     - If the presenter's connection blips, the page reconnects and carries on: each new
       recording gets a fresh ffmpeg, and the MP3 frames continue on the same Famcast link.
   CART WALL
   Short audio (jingles, SFX, clips, ads) stored on the Disk, fired live from the desk.
   ============================================================ */
const fs = require("fs");
const path = require("path");
const net = require("net");
const tls = require("tls");
const { spawn } = require("child_process");

module.exports = function setupBroadcast(h) {
  const { userFromToken, sanitize, sendTo, isOpen, allSockets, canManage, DATA_DIR, sniffAudio, readRaw, readBody, sendJson, rid, AUDIO_MIME, access } = h;

  /* ---------------- ffmpeg + Famcast settings ---------------- */
  let FFMPEG = process.env.FFMPEG_PATH || "";
  if (!FFMPEG) { try { FFMPEG = require("ffmpeg-static") || ""; } catch (_) {} }
  if (!FFMPEG) FFMPEG = "ffmpeg";  const SRC_URL = (process.env.FAMCAST_SOURCE_URL || "https://sv2.famcast.co.za:8845/stream").trim();
  const SRC_USER = (process.env.FAMCAST_SOURCE_USER || "source").trim();
  const SRC_PASS = (process.env.FAMCAST_SOURCE_PASSWORD || "").trim();
  const QUALITIES = [64, 96, 128, 192];
  const GONE_GRACE = 45 * 1000;      // presenter's page lost its connection: keep the show this long
  const MAX_CHUNK = 2 * 1024 * 1024;
  const MAX_PREVIEWS = 20;

  let bc = null;   // the live show (one at a time)
  let newsOwner = null;   // a news bulletin on air: { kbps, ice } (see newsStart below)
  const previews = new Set();
  let lastStopAt = 0;   // when we last told Famcast's source to go away (see the 403 retry below)

  /* newscast: scheduled news audio (see newscast.js) */
  const ncm = require("./newscast")(h);

  const famcastReady = () => !!SRC_PASS;
  function view() {
    return {
      type: "bc-state", famcastReady: famcastReady(),
      news: ncm.newsView(),   // null when nothing playing, otherwise { id, title, by, since, endsAt }
      live: bc ? {
        by: bc.name, userId: bc.userId, since: bc.since, kbps: bc.kbps, target: bc.target,
        connected: isOpen(bc.ws), receiving: Date.now() - bc.lastData < 5000,
        famcast: bc.target === "famcast" ? bc.ice.state : "off", error: bc.ice.error || bc.ffError || "",
        bytesIn: bc.bytesIn, bytesOut: bc.bytesOut,
        rec: bc.rec ? { since: bc.rec.start, bytes: bc.rec.bytes } : null,
      } : null,
      recSeq,   // changes whenever a recording is saved or deleted (pages reload their list)
    };
  }
  function push() {
    const v = view();
    for (const w of allSockets()) if (isOpen(w) && w.bcViewer) sendTo(w, v);
  }
  let pushTimer = null;
  function pushSoon() { if (!pushTimer) pushTimer = setTimeout(() => { pushTimer = null; push(); }, 400); }

  /* ---------------- encoder ---------------- */
  function stopFfmpeg() {
    if (!bc || !bc.ff) return;
    const ff = bc.ff; bc.ff = null;
    try { ff.stdin.end(); } catch (_) {}
    setTimeout(() => { try { ff.kill("SIGKILL"); } catch (_) {} }, 3000);
  }
  function startFfmpeg() {
    // Small probe: start encoding at once instead of buffering ~5 s to guess the format.
    const args = ["-hide_banner", "-loglevel", "error", "-probesize", "32768", "-analyzeduration", "0", "-fflags", "+nobuffer",
      "-i", "pipe:0", "-vn", "-ac", "2", "-ar", "44100",
      // -flush_packets 1: send each MP3 frame at once (no 1-2 s lag on air or when saving)
      "-c:a", "libmp3lame", "-b:a", bc.kbps + "k", "-flush_packets", "1",
      "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1"];
    let ff;
    try { ff = spawn(FFMPEG, args, { stdio: ["pipe", "pipe", "pipe"] }); }
    catch (e) { bc.ffError = "The audio encoder (ffmpeg) isn't available on the server."; pushSoon(); return null; }
    bc.ff = ff; bc.ffError = "";
    let err = "";
    ff.stdout.on("data", onMp3);
    ff.stderr.on("data", (c) => { err = (err + c.toString()).slice(-400); });
    ff.stdin.on("error", () => {});
    ff.on("error", () => { if (bc && bc.ff === ff) { bc.ff = null; bc.ffError = "The audio encoder (ffmpeg) isn't available on the server."; pushSoon(); } });
    ff.on("close", (code) => {
      if (bc && bc.ff === ff) { bc.ff = null; if (code) { bc.ffError = "The encoder stopped (" + (err.trim().split("\n").pop() || code) + ")."; pushSoon(); } }
    });
    return ff;
  }
  function onMp3(chunk) {
    if (!bc) return;
    bc.bytesOut += chunk.length;
    for (const res of previews) { try { res.write(chunk); } catch (_) {} }
    if (bc.target === "famcast") iceWrite(chunk);
    if (bc.rec) recWrite(chunk);
  }

  /* ---------------- recording the show (the exact MP3 that goes on air) ---------------- */
  const REC_DIR = path.join(DATA_DIR, "recordings");
  const REC_FILE = path.join(DATA_DIR, "recordings.json");
  const REC_MAX_TOTAL = (parseInt(process.env.RECORDINGS_MAX_MB, 10) || 600) * 1024 * 1024;
  try { fs.mkdirSync(REC_DIR, { recursive: true }); } catch (_) {}
  let recs = { items: [] };
  try { const j = JSON.parse(fs.readFileSync(REC_FILE, "utf8").replace(/^\uFEFF/, "")); if (j && Array.isArray(j.items)) recs = j; } catch (_) {}
  recs.items = recs.items.filter((r) => { try { return fs.existsSync(path.join(REC_DIR, r.file)); } catch (_) { return false; } });
  // Leftovers (a download finished just before a restart, or a recording cut by a crash): remove them.
  try {
    const keep = new Set(recs.items.map((r) => r.file));
    fs.readdirSync(REC_DIR).forEach((f) => { if (!keep.has(f)) { try { fs.unlinkSync(path.join(REC_DIR, f)); } catch (_) {} } });
  } catch (_) {}
  // Downloaded recordings: gone from the list at once, the file itself 2 minutes later
  // (a phone that retries the download still gets it).
  const downloaded = new Map();   // id -> recording
  const DOWNLOAD_GRACE = (parseInt(process.env.REC_DOWNLOAD_GRACE_S, 10) || 120) * 1000;
  function markDownloaded(r) {
    if (downloaded.has(r.id)) return;
    downloaded.set(r.id, r);
    recs.items = recs.items.filter((x) => x.id !== r.id);
    saveRecs(); recSeq = Date.now(); push();
    setTimeout(() => { downloaded.delete(r.id); try { fs.unlinkSync(path.join(REC_DIR, r.file)); } catch (_) {} }, DOWNLOAD_GRACE);
  }
  let recSeq = Date.now();
  const saveRecs = () => { try { fs.writeFileSync(REC_FILE, JSON.stringify(recs, null, 2)); } catch (_) {} };
  const recUsed = () => recs.items.reduce((n, r) => n + (r.size || 0), 0);
  function saStamp(t) {   // "2026-11-18 14:05" in South Africa
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
      return p.year + "-" + p.month + "-" + p.day + " " + p.hour + ":" + p.minute;
    } catch (_) { return new Date(t).toISOString().slice(0, 16).replace("T", " "); }
  }
  function startRec(title) {
    if (!bc || bc.rec) return null;
    if (recUsed() >= REC_MAX_TOTAL) return "Recording storage is full. Delete old recordings first.";
    const start = Date.now(), stamp = saStamp(start);
    const id = "rec" + start.toString(36) + rid(3);
    const file = "show-" + stamp.replace(/[^0-9]/g, "").slice(0, 12) + "-" + id + ".mp3";
    let out;
    try { out = fs.createWriteStream(path.join(REC_DIR, file)); } catch (_) { return "Couldn't start the recording on the server."; }
    out.on("error", () => { if (bc && bc.rec && bc.rec.out === out) { bc.rec = null; recNote("The recording stopped: the server couldn't write it."); } });
    const name = sanitize(title, 80).trim() || (bc.name + " · " + stamp);
    bc.rec = { id, file, out, start, bytes: 0, title: name, by: bc.userId, byName: bc.name, kbps: bc.kbps };
    return null;
  }
  function recWrite(chunk) {
    const r = bc.rec;
    r.bytes += chunk.length;
    try { r.out.write(chunk); } catch (_) {}
    if (recUsed() + r.bytes > REC_MAX_TOTAL) { finishRec(); recNote("Recording storage is full, so the recording stopped and was saved. Delete old recordings to record more."); }
  }
  function recNote(text) { if (bc && bc.ws) sendTo(bc.ws, { type: "bc-note", text }); }
  function finishRec() {   // close the file and list it
    if (!bc || !bc.rec) return null;
    const r = bc.rec; bc.rec = null;
    const show = bc;
    r.out.end(() => listRecording(r, show.ws));
    return r;
  }
  // A recording's file is closed: add it to the list (or drop it if almost nothing was recorded).
  function listRecording(r, ws) {
    let size = r.bytes;
    try { size = fs.statSync(path.join(REC_DIR, r.file)).size; } catch (_) {}
    if (size < 2000) { try { fs.unlinkSync(path.join(REC_DIR, r.file)); } catch (_) {} return; }
    const item = { id: r.id, file: r.file, title: r.title, by: r.by, byName: r.byName, start: r.start, end: Date.now(), size, kbps: r.kbps };
    recs.items.unshift(item); saveRecs(); recSeq = Date.now();
    if (ws) sendTo(ws, { type: "bc-recorded", rec: recView(item) });
    push();
  }
  const recView = (r) => ({ id: r.id, title: r.title, by: r.by, byName: r.byName, start: r.start, end: r.end, size: r.size, kbps: r.kbps, secs: Math.round((r.end - r.start) / 1000) });
  function newRecFile(title, fallbackName) {
    const start = Date.now(), stamp = saStamp(start);
    const id = "rec" + start.toString(36) + rid(3);
    const file = "show-" + stamp.replace(/[^0-9]/g, "").slice(0, 12) + "-" + id + ".mp3";
    const out = fs.createWriteStream(path.join(REC_DIR, file));
    return { id, file, out, start, bytes: 0, title: sanitize(title, 80).trim() || (fallbackName + " · " + stamp) };
  }

  /* ---------------- REC while NOT live: a recording-only session ----------------
     The studio sends its mix over a separate connection. It's turned into MP3 and
     saved to Recordings; nothing goes to Famcast or to listeners. If the presenter
     goes live meanwhile, this recording simply carries on. */
  const solos = new Set();
  const SOLO_MAX = 6;
  function soloStart(ws, u, d) {
    if (ws.solo) return sendTo(ws, { type: "rec-solo-ok", since: ws.solo.start });
    if (solos.size >= SOLO_MAX) return sendTo(ws, { type: "bc-note", bad: true, text: "Too many studios are recording right now. Try again in a minute." });
    if (recUsed() >= REC_MAX_TOTAL) return sendTo(ws, { type: "bc-note", bad: true, text: "Recording storage is full. Delete old recordings first." });
    const kbps = QUALITIES.includes(Number(d.kbps)) ? Number(d.kbps) : 128;
    let f;
    try { f = newRecFile(d.title, sanitize(u.name, 40)); } catch (_) { return sendTo(ws, { type: "bc-note", bad: true, text: "Couldn't start the recording on the server." }); }
    const s = { ...f, ws, by: u.id, byName: sanitize(u.name, 40), kbps, ff: null, done: false };
    f.out.on("error", () => { soloStop(s, "The recording stopped: the server couldn't write it."); });
    solos.add(s); ws.solo = s;
    sendTo(ws, { type: "rec-solo-ok", since: s.start });
  }
  function soloEncoder(s) {
    const args = ["-hide_banner", "-loglevel", "error", "-probesize", "32768", "-analyzeduration", "0", "-fflags", "+nobuffer",
      "-i", "pipe:0", "-vn", "-ac", "2", "-ar", "44100",
      "-c:a", "libmp3lame", "-b:a", s.kbps + "k", "-flush_packets", "1", "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1"];
    let ff;
    try { ff = spawn(FFMPEG, args, { stdio: ["pipe", "pipe", "pipe"] }); } catch (_) { return null; }
    ff.stdin.on("error", () => {});
    ff.stderr.on("data", () => {});
    ff.stdout.on("data", (c) => {
      if (s.done && !s.closing) return;
      s.bytes += c.length;
      try { s.out.write(c); } catch (_) {}
      if (recUsed() + s.bytes > REC_MAX_TOTAL) soloStop(s, "Recording storage is full, so the recording stopped and was saved.");
    });
    ff.on("error", () => { if (s.ff === ff) { s.ff = null; soloStop(s, "The audio encoder (ffmpeg) isn't available on the server."); } });
    ff.on("close", () => { if (s.ff === ff) s.ff = null; if (s.closing) soloClose(s); });
    return ff;
  }
  function soloStop(s, note) {   // finish encoding what's left, then save
    if (s.done) return;
    s.done = true; s.closing = true;
    solos.delete(s);
    if (s.ws && s.ws.solo === s) s.ws.solo = null;
    if (note && s.ws) sendTo(s.ws, { type: "bc-note", bad: true, text: note });
    if (s.ff) { try { s.ff.stdin.end(); } catch (_) {} setTimeout(() => { if (s.ff) { try { s.ff.kill("SIGKILL"); } catch (_) {} } }, 5000); }
    else soloClose(s);
  }
  function soloClose(s) {
    if (s.closed) return;
    s.closed = true;
    s.out.end(() => listRecording(s, s.ws));
  }

  function onWs(ws, d) {
    if (d.type === "rec-solo-start" || d.type === "rec-solo-stop") {
      const u = d.token ? userFromToken(String(d.token)) : null;
      if (!u) return sendTo(ws, { type: "bc-error", error: "Log in again to record." });
      if (d.type === "rec-solo-start") soloStart(ws, u, d);
      else if (ws.solo) soloStop(ws.solo);
      return;
    }
    return onWsMain(ws, d);
  }

  /* ---------------- Famcast (Icecast "source" connection) ----------------
     Done the way broadcast encoders (libshout, BUTT, Miradio) do it: one raw TCP/TLS
     connection, a PUT request with "Expect: 100-continue", then the MP3 as one plain,
     continuous body. Not node's http.request: that sends the body "chunked", which
     Icecast doesn't understand (it drops the connection). Audio produced before Icecast
     says "go ahead" is held briefly and sent as soon as it does. */
  const ICE_HOLD_MAX = 256 * 1024;   // ~15 s at 128 kbps
  // `owner` is the live show (bc) or the news bulletin (newsOwner); each has its own .ice
  function iceWrite(chunk, owner) {
    owner = owner || bc;
    if (!owner) return;
    const ice = owner.ice;
    if (ice.fatal) return;
    if (!ice.sock) { if (Date.now() >= ice.retryAt) iceConnect(owner); else return; }
    if (!ice.sock) return;
    if (ice.ready) { try { ice.sock.write(chunk); } catch (_) {} return; }
    ice.hold.push(chunk); ice.held += chunk.length;
    while (ice.held > ICE_HOLD_MAX && ice.hold.length) ice.held -= ice.hold.shift().length;   // keep the newest audio
  }
  function iceConnect(owner) {
    owner = owner || bc;
    const ice = owner.ice;
    let u;
    try { u = new URL(SRC_URL); } catch (_) { ice.state = "error"; ice.error = "FAMCAST_SOURCE_URL isn't a valid address."; ice.fatal = true; pushSoon(); return; }
    const secure = u.protocol === "https:";
    const port = Number(u.port) || (secure ? 443 : 80);
    const show = owner;
    const sock = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port });
    ice.sock = sock; ice.ready = false; ice.hold = []; ice.held = 0; ice.state = "connecting"; ice.error = "";
    let head = "", answered = false, goTimer = 0;
    const mine = () => (show === bc || show === newsOwner) && ice.sock === sock;
    const drop = (msg, retryMs, fatal) => {
      clearTimeout(timer); clearTimeout(goTimer);
      if (!mine()) return;
      ice.sock = null; ice.ready = false; ice.hold = []; ice.held = 0;
      ice.state = "error"; ice.error = msg; ice.fatal = !!fatal; ice.retryAt = Date.now() + (retryMs || 5000);
      try { sock.destroy(); } catch (_) {}
      pushSoon();
    };
    const timer = setTimeout(() => { if (!answered) drop("Famcast didn't answer (" + u.hostname + ":" + port + "). Retrying…", 5000); }, 10000);
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 15000);
    sock.on(secure ? "secureConnect" : "connect", () => {
      if (!mine()) return;
      const host = u.hostname + (u.port ? ":" + u.port : "");
      sock.write([
        "PUT " + (u.pathname || "/") + u.search + " HTTP/1.1",
        "Host: " + host,
        "Authorization: Basic " + Buffer.from(SRC_USER + ":" + SRC_PASS).toString("base64"),
        "User-Agent: RamatlabamaFM-Studio/1.0",
        "Content-Type: audio/mpeg",
        "Ice-Name: Ramatlabama FM",
        "Ice-Description: Live from the Ramatlabama FM studio",
        "Ice-Public: 0",
        "Ice-Audio-Info: bitrate=" + show.kbps,
        "Expect: 100-continue",
        "", "",
      ].join("\r\n"));
    });
    // Famcast (Icecast KH) answers "100 Continue" first and only THEN checks the password:
    // a "401" can follow straight after. So after a 100 we wait a moment for a refusal
    // before sending audio; a 200 (or nothing more) means we're on.
    const goAhead = () => {
      if (!mine() || answered) return;
      answered = true; clearTimeout(timer); clearTimeout(goTimer);
      ice.ready = true; ice.state = "on"; ice.error = "";
      const held = ice.hold; ice.hold = []; ice.held = 0;
      for (const c of held) { try { sock.write(c); } catch (_) {} }
      pushSoon();
    };
    const refuse = (code, first, text) => {
      answered = true; clearTimeout(goTimer);
      if (code === 401) drop("Famcast refused the source password (or the username). Check FAMCAST_SOURCE_PASSWORD and FAMCAST_SOURCE_USER.", 0, true);
      else if (code === 403 || /in use|already/i.test(text)) {
        // Right after END LIVE, Famcast can take a few seconds to notice the old connection
        // dropped. Keep quietly retrying for a short while before calling it "busy".
        const quiet = Date.now() - lastStopAt < 15000;
        drop(quiet ? "Reconnecting to Famcast…" : "Famcast is busy: another studio (for example Miradio) is live on this stream. Stop it there; we keep trying.", quiet ? 1000 : 8000);
      }
      else if (code === 404) drop("Famcast doesn't know the mount " + u.pathname + ". Check FAMCAST_SOURCE_URL.", 0, true);
      else drop("Famcast answered " + (code || JSON.stringify(first.slice(0, 40))) + (text ? " (" + text.trim().slice(0, 80) + ")" : "") + ". Retrying…", 8000);
    };
    sock.on("data", (buf) => {
      if (!mine() || answered) return;   // once on air Icecast sends nothing we need
      head += buf.toString("latin1");
      if (head.length > 8192) return refuse(0, head.slice(0, 40), "");
      // Read every complete reply so far ("100 Continue" may be followed by the real answer).
      let rest = head, sawContinue = false;
      for (;;) {
        const end = rest.indexOf("\r\n\r\n");
        if (end < 0) break;
        const first = rest.split("\r\n")[0] || "";
        const code = Number((first.match(/^(?:HTTP|ICE)\/\d(?:\.\d)?\s+(\d{3})/) || [])[1]);
        const after = rest.slice(end + 4);
        if (code === 100) { sawContinue = true; rest = after; continue; }
        if (code >= 200 && code < 300) return goAhead();
        return refuse(code, first, after);
      }
      if (sawContinue && !goTimer) goTimer = setTimeout(goAhead, 1200);   // no refusal after the 100: go
    });
    sock.on("error", (e) => drop("Can't reach Famcast (" + (e.code || e.message) + " on " + u.hostname + ":" + port + "). Retrying…", 5000));
    sock.on("close", () => { if (mine()) drop(ice.ready ? "Famcast closed the connection. Reconnecting…" : "Famcast closed the connection before answering. Retrying…", 2000); });
    pushSoon();
  }
  function iceClose() {
    if (!bc || !bc.ice.sock) return;
    const s = bc.ice.sock;
    bc.ice.sock = null; bc.ice.ready = false; bc.ice.hold = []; bc.ice.held = 0;
    lastStopAt = Date.now();
    // A graceful end() waits for Famcast to acknowledge, which can be slow; a prompt
    // destroy() tells the OS to drop the TCP connection at once, so Famcast notices
    // the source is gone sooner and frees the mount faster for the next GO LIVE.
    try { s.end(); } catch (_) {}
    setTimeout(() => { try { s.destroy(); } catch (_) {} }, 300);
  }

  /* ---------------- the show ---------------- */
  function stopShow(reason) {
    if (!bc) return;
    const show = bc;
    finishRec();   // going off air saves the recording
    stopFfmpeg(); iceClose();
    for (const res of previews) { try { res.end(); } catch (_) {} }
    previews.clear();
    bc = null;
    if (show.ws) { sendTo(show.ws, { type: "bc-ended", reason: reason || "" }); show.ws.bcOwner = false; }
    push();
  }
  setInterval(() => {
    if (bc && !isOpen(bc.ws) && bc.goneAt && Date.now() - bc.goneAt > GONE_GRACE) stopShow("The studio lost its connection.");
    else if (bc) pushSoon();   // keeps the byte counters and "receiving" fresh on screen
  }, 3000);

  /* Timeslot reminders for whoever is live (never cuts them off):
     5 minutes before their slot ends, and once when the next show's slot has started. */
  setInterval(() => {
    if (!bc || !access || bc.role === "god") return;
    const who = { id: bc.userId, role: bc.role };
    const now = access.check(who);
    if (!now.ok) {
      const k = "over|" + (now.slot ? now.slot.show + now.slot.start : "");
      if (bc.slotNote !== k) {
        bc.slotNote = k;
        recNote("⏰ Your timeslot has ended. It's now " + access.label(now.slot) + ". You can carry on until they go live; they'll take over then.");
      }
      return;
    }
    const soon = access.check(who, Date.now() + 5 * 60 * 1000);
    if (!soon.ok && now.slot) {
      const k = "soon|" + now.slot.show + now.slot.end;
      if (bc.slotNote !== k) {
        bc.slotNote = k;
        recNote("⏰ Your timeslot ends at " + now.slot.end + ". Next: " + access.label(soon.slot) + ".");
      }
    }
  }, 20 * 1000);

  /* now that stopShow / onMp3 / iceWrite / previews / push are all defined, give newscast
     access to them so it can drive the same ffmpeg→Famcast pipeline from a file */
  /* News bulletins run with no live show (stopShow sets bc = null), so they get their
     own Famcast source connection instead of going through onMp3/bc. */
  function newsStart(kbps) {
    newsEnd();
    newsOwner = { kbps: kbps || 128, ice: { sock: null, ready: false, hold: [], held: 0, state: "off", error: "", retryAt: 0, fatal: false } };
  }
  function newsMp3(chunk) {
    if (!newsOwner) return;
    for (const res of previews) { try { res.write(chunk); } catch (_) {} }
    if (famcastReady()) iceWrite(chunk, newsOwner);
  }
  function newsEnd() {
    if (!newsOwner) return;
    const ice = newsOwner.ice;
    newsOwner = null;
    if (ice.sock) {
      const s = ice.sock; ice.sock = null;
      lastStopAt = Date.now();
      try { s.end(); } catch (_) {}
      setTimeout(() => { try { s.destroy(); } catch (_) {} }, 300);
    }
  }
  ncm.register({ onMp3: newsMp3, newsStart, newsEnd, iceWrite, previews, stopShow, push, FFMPEG, kbps: 128 });

  function onWsMain(ws, d) {
    if (d.type === "bc-hello") {
      const u = d.token ? userFromToken(String(d.token)) : null;
      if (!u) return sendTo(ws, { type: "bc-error", error: "Log in again." });
      ws.bcViewer = u.id;
      sendTo(ws, view());
      return;
    }
    if (d.type === "bc-start") {
      const u = d.token ? userFromToken(String(d.token)) : null;
      if (!u) return sendTo(ws, { type: "bc-error", error: "Log in again to go live." });
      ws.bcViewer = u.id;
      if (ncm.isNewsPlaying()) return sendTo(ws, { type: "bc-error", error: "A news bulletin is on air right now. You can go live once it finishes." });
      // Timeslots (server/liveaccess.js): only the show's presenters, people the God Admin
      // authorised for it, and the God Admin may go live. Someone already live carries on.
      const acc = access ? access.check(u) : { ok: true };
      if (!(bc && bc.userId === u.id) && !acc.ok) return sendTo(ws, { type: "bc-error", error: acc.reason, slotLocked: true });
      if (bc && bc.userId !== u.id && (isOpen(bc.ws) || Date.now() - bc.goneAt < GONE_GRACE)) {
        // The live presenter's slot is over (they're still on because nobody had arrived):
        // whoever owns this slot may take over. The God Admin may always take over.
        const overran = access ? !access.check({ id: bc.userId, role: bc.role }).ok : false;
        const mayTake = u.role === "god" || overran;
        if (d.force && mayTake) stopShow(overran ? "Your timeslot has ended. " + sanitize(u.name, 40) + " has taken over for their show." : "Taken over by " + sanitize(u.name, 40) + ".");
        else return sendTo(ws, { type: "bc-error", busy: true, canTakeOver: mayTake,
          error: overran ? bc.name + " is still live from the previous show. This is your timeslot, so you can take over." : bc.name + " is live right now." });
      }
      if (bc && bc.userId !== u.id) stopShow("");
      if (bc && bc.userId === u.id) {          // same presenter: a new recording (reconnect or another tab)
        if (bc.ws && bc.ws !== ws) { sendTo(bc.ws, { type: "bc-ended", reason: "You went live from another window." }); bc.ws.bcOwner = false; }
        stopFfmpeg();
        bc.ws = ws; bc.goneAt = 0;
      } else {
        const kbps = QUALITIES.includes(Number(d.kbps)) ? Number(d.kbps) : 128;
        const target = famcastReady() && d.target !== "preview" ? "famcast" : "preview";
        bc = { userId: u.id, role: u.role, name: sanitize(u.name, 40), ws, since: Date.now(), kbps, target, ff: null, ffError: "",
          ice: { sock: null, ready: false, hold: [], held: 0, state: "off", error: "", retryAt: 0, fatal: false }, bytesIn: 0, bytesOut: 0, lastData: 0, goneAt: 0 };
      }
      ws.bcOwner = true;
      sendTo(ws, { type: "bc-ok", target: bc.target, kbps: bc.kbps, since: bc.since, famcastReady: famcastReady() });
      push();
      return;
    }
    if (d.type === "bc-record") {   // REC on / off during the show
      const u = d.token ? userFromToken(String(d.token)) : null;
      if (!bc || !u || bc.userId !== u.id) return sendTo(ws, { type: "bc-note", text: "Go live first: the recording is of the show on air.", bad: true });
      if (d.on) { const err = startRec(d.title); if (err) sendTo(ws, { type: "bc-note", text: err, bad: true }); }
      else finishRec();
      push();
      return;
    }
    if (d.type === "bc-stop") {
      const u = d.token ? userFromToken(String(d.token)) : null;
      if (!bc || !u) return;
      if (bc.ws === ws || bc.userId === u.id || canManage(u.role)) stopShow(bc.userId === u.id ? "" : "Stopped by " + sanitize(u.name, 40) + ".");
      return;
    }
  }
  function onBinary(ws, buf) {
    if (ws.solo) {   // a recording-only session (REC while not live)
      const s = ws.solo;
      if (!buf || buf.length > MAX_CHUNK || s.done) return;
      if (!s.ff && !(s.ff = soloEncoder(s))) return soloStop(s, "The audio encoder (ffmpeg) isn't available on the server.");
      try { s.ff.stdin.write(buf); } catch (_) {}
      return;
    }
    if (!bc || bc.ws !== ws || !buf || buf.length > MAX_CHUNK) return;
    if (!bc.ff && !startFfmpeg()) return;
    bc.bytesIn += buf.length; bc.lastData = Date.now();
    try { bc.ff.stdin.write(buf); } catch (_) {}
  }
  function onClose(ws) {
    if (ws.solo) soloStop(ws.solo);   // the studio closed or lost its connection: save what was recorded
    if (bc && bc.ws === ws) { bc.ws = null; bc.goneAt = Date.now(); stopFfmpeg(); push(); }
  }

  /* ---------------- cart wall ---------------- */
  const CARTS_DIR = path.join(DATA_DIR, "carts");
  const CARTS_FILE = path.join(DATA_DIR, "carts.json");
  try { fs.mkdirSync(CARTS_DIR, { recursive: true }); } catch (_) {}
  const CART_CATS = ["jingles", "sfx", "clips", "ads"];
  const CART_MAX_BYTES = 8 * 1024 * 1024, CART_MAX_COUNT = 150, CART_MAX_TOTAL = 250 * 1024 * 1024;
  let carts = { items: [] };
  try { const j = JSON.parse(fs.readFileSync(CARTS_FILE, "utf8").replace(/^\uFEFF/, "")); if (j && Array.isArray(j.items)) carts = j; } catch (_) {}
  carts.items = carts.items.filter((c) => { try { return fs.existsSync(path.join(CARTS_DIR, c.file)); } catch (_) { return false; } });
  const saveCarts = () => { try { fs.writeFileSync(CARTS_FILE, JSON.stringify(carts, null, 2)); } catch (_) {} };
  const cartView = (c) => ({ id: c.id, title: c.title, cat: c.cat, size: c.size || 0, by: c.by || "", byName: c.byName || "", url: "/carts/" + encodeURIComponent(c.file) });
  const canRemoveCart = (u, c) => !!u && (canManage(u.role) || (!!c.by && c.by === u.id));
  const cartsReply = (u) => ({ ok: true, carts: carts.items.map(cartView), meId: u.id, canManage: canManage(u.role) });

  async function onHttp(req, res, url, p) {
    /* ---- staff: listen to the show as it leaves the studio (preview / checking) ---- */
    if (p === "/api/broadcast/listen" && req.method === "GET") {
      const u = userFromToken(String(url.searchParams.get("t") || ""));
      if (!u) { res.writeHead(403); res.end("Forbidden"); return true; }
      if (!bc) { res.writeHead(404); res.end("Nobody is live"); return true; }
      if (previews.size >= MAX_PREVIEWS) { res.writeHead(503); res.end("Too many listeners"); return true; }
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      previews.add(res);
      req.on("close", () => previews.delete(res));
      return true;
    }
    /* ---- recordings: list, download, delete (staff only) ---- */
    if (p === "/api/recordings/list" && req.method === "POST") {
      const body = await readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      sendJson(res, 200, { ok: true, recordings: recs.items.map(recView), used: recUsed(), max: REC_MAX_TOTAL, canManage: canManage(u.role) }); return true;
    }
    if (p === "/api/recordings/delete" && req.method === "POST") {
      const body = await readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      const r = recs.items.find((x) => x.id === String(body.id));
      if (r && !(canManage(u.role) || r.by === u.id)) { sendJson(res, 403, { ok: false, error: "You can only delete your own recordings." }); return true; }
      if (r) { try { fs.unlinkSync(path.join(REC_DIR, r.file)); } catch (_) {} recs.items = recs.items.filter((x) => x !== r); saveRecs(); recSeq = Date.now(); push(); }
      sendJson(res, 200, { ok: true, recordings: recs.items.map(recView), used: recUsed(), max: REC_MAX_TOTAL, canManage: canManage(u.role) }); return true;
    }
    if (p.startsWith("/api/recordings/file/") && (req.method === "GET" || req.method === "HEAD")) {
      const u = userFromToken(String(url.searchParams.get("t") || ""));
      if (!u) { res.writeHead(403); res.end("Forbidden"); return true; }
      const rid0 = p.slice("/api/recordings/file/".length);
      const r = recs.items.find((x) => x.id === rid0) || downloaded.get(rid0);
      if (!r) { res.writeHead(404); res.end("Not found"); return true; }
      const isDownload = url.searchParams.get("dl") === "1";
      const fp = path.join(REC_DIR, path.basename(r.file));
      fs.stat(fp, (err, st) => {
        if (err) { res.writeHead(404); return res.end("Not found"); }
        // File name = the recording's title (UTF-8 for modern browsers, a plain fallback for old ones).
        const title = (r.title.replace(/[\\/:*?"<>|\u0000-\u001F]+/g, " ").replace(/\s+/g, " ").trim() || "show") + ".mp3";
        const ascii = title.replace(/[^\x20-\x7E]+/g, "-").replace(/"/g, "");
        const headers = { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" };
        if (isDownload) headers["Content-Disposition"] = 'attachment; filename="' + ascii + "\"; filename*=UTF-8''" + encodeURIComponent(title);
        let start = 0, end = st.size - 1, code = 200;
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || "").trim());
        if (m && (m[1] || m[2])) {
          if (m[1] === "") start = Math.max(0, st.size - parseInt(m[2], 10));
          else { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), st.size - 1); }
          if (start > end) { res.writeHead(416, { "Content-Range": "bytes */" + st.size }); return res.end(); }
          code = 206; headers["Content-Range"] = "bytes " + start + "-" + end + "/" + st.size;
        }
        headers["Content-Length"] = end - start + 1;
        res.writeHead(code, headers);
        if (req.method === "HEAD") return res.end();
        // A download that sent the file all the way to the last byte = done: remove it from the server.
        // (Listening with ▷ or replaying on a deck never deletes anything.)
        if (isDownload && end === st.size - 1) {
          let sent = 0;
          const need = end - start + 1;
          res.on("finish", () => { if (sent >= need && (start === 0 || code === 206)) markDownloaded(r); });
          const rs = fs.createReadStream(fp, { start, end });
          rs.on("data", (c) => { sent += c.length; });
          rs.on("error", () => res.destroy());
          rs.pipe(res);
          return;
        }
        const rs = fs.createReadStream(fp, { start, end }); rs.on("error", () => res.destroy()); rs.pipe(res);
      });
      return true;
    }
    if (p === "/api/carts/list" && req.method === "POST") {
      const body = await readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      sendJson(res, 200, cartsReply(u)); return true;
    }
    if (p === "/api/carts/upload" && req.method === "POST") {
      const u = userFromToken(String(req.headers["x-token"] || ""));
      if (!u) { req.resume(); sendJson(res, 403, { ok: false, error: "Log in to add carts." }); return true; }
      if (carts.items.length >= CART_MAX_COUNT) { req.resume(); sendJson(res, 400, { ok: false, error: "The cart wall is full. Delete some first." }); return true; }
      let title = "", cat = "";
      try { title = sanitize(decodeURIComponent(String(req.headers["x-title"] || "")), 60).trim(); } catch (_) {}
      try { cat = decodeURIComponent(String(req.headers["x-cat"] || "")).toLowerCase(); } catch (_) {}
      if (!CART_CATS.includes(cat)) { req.resume(); sendJson(res, 400, { ok: false, error: "Choose Jingles, SFX, Clips or Ads." }); return true; }
      const buf = await readRaw(req, CART_MAX_BYTES);
      if (!buf) { sendJson(res, 413, { ok: false, error: "That file is too big (max 8 MB)." }); return true; }
      const used = carts.items.reduce((n, c) => n + (c.size || 0), 0);
      if (used + buf.length > CART_MAX_TOTAL) { sendJson(res, 400, { ok: false, error: "Cart storage is full. Delete some first." }); return true; }
      const ext = sniffAudio(buf);
      if (!ext) { sendJson(res, 400, { ok: false, error: "Use MP3, M4A or OGG audio files." }); return true; }
      const id = "ct" + Date.now().toString(36) + rid(3);
      const file = id + ext;
      try { fs.writeFileSync(path.join(CARTS_DIR, file), buf); } catch (_) { sendJson(res, 500, { ok: false, error: "Could not save the file." }); return true; }
      carts.items.push({ id, file, title: title || "Untitled", cat, size: buf.length, ts: Date.now(), by: u.id, byName: sanitize(u.name, 40) });
      saveCarts();
      sendJson(res, 200, cartsReply(u)); return true;
    }
    if (p === "/api/carts/delete" && req.method === "POST") {
      const body = await readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      const c = carts.items.find((x) => x.id === String(body.id));
      if (c && !canRemoveCart(u, c)) { sendJson(res, 403, { ok: false, error: "You can only delete carts you added." }); return true; }
      if (c) {
        try { fs.unlinkSync(path.join(CARTS_DIR, c.file)); } catch (_) {}
        carts.items = carts.items.filter((x) => x.id !== c.id);
        saveCarts();
      }
      sendJson(res, 200, cartsReply(u)); return true;
    }
    if (p.startsWith("/carts/") && (req.method === "GET" || req.method === "HEAD")) {
      let name = "";
      try { name = path.basename(decodeURIComponent(p.slice("/carts/".length))); } catch (_) {}
      const fp = path.join(CARTS_DIR, name);
      if (!name || !fp.startsWith(CARTS_DIR + path.sep)) { res.writeHead(403); res.end("Forbidden"); return true; }
      fs.readFile(fp, (err, data) => {
        if (err) { res.writeHead(404); return res.end("Not found"); }
        res.writeHead(200, { "Content-Type": AUDIO_MIME[path.extname(name).toLowerCase()] || "application/octet-stream", "Cache-Control": "public, max-age=86400", "Content-Length": data.length });
        res.end(req.method === "HEAD" ? undefined : data);
      });
      return true;
    }
    return false;
  }

  // `news` is the ONE scheduled-news instance (it is wired to the live show above), so
  // server.js must route /api/newscast/* to this same object and never create a second one.
  return { onWs, onBinary, onClose, onHttp, isLive: () => !!bc, news: ncm,
    // who is on Famcast from the desk right now ("" when nobody, or only a preview)
    liveName: () => (bc && bc.target === "famcast" ? bc.name : ncm.isNewsPlaying() ? "News bulletin" : ""),
    onFamcast: () => !!((bc && bc.target === "famcast" && bc.ice.state === "on") || (newsOwner && newsOwner.ice.state === "on")) };
};
