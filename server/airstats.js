/* ============================================================
   Ramatlabama FM — Show air statistics
   Every 30 s the server notes whether the station is live on Famcast (from the desk or an
   outside source such as Miradio) and, if it is the desk, who is live. Minutes are kept per
   South African day together with a snapshot of that day's show schedule, so later edits to
   the schedule don't rewrite history.
   A scheduled show counts as AIRED when the station was live for at least AIRED_MIN minutes
   inside its time slot. Slots hosted by "Auto DJ" are placeholders and are left out.
   File: DATA_DIR/airlog.json
     { since: { date, min }, days: { "YYYY-MM-DD": { plan: [{start,end,show,host}], m: { "605": "name" } } } }
   ============================================================ */
const path = require("path");

module.exports = function setupAirStats(h) {
  const { DATA_DIR, loadJson, saveJson, getContent, isOnAir, liveName, userFromToken, canManage, readBody, sendJson } = h;

  const FILE = path.join(DATA_DIR, "airlog.json");
  const AIRED_MIN = 15;          // minutes live inside the slot for it to count as aired
  const KEEP_DAYS = 400;
  const MAX_RANGE = 62;
  const SKIP_HOSTS = ["auto dj"];

  let st = loadJson(FILE, { since: null, days: {} });
  if (!st.days || typeof st.days !== "object") st.days = {};
  let dirty = false;
  const save = () => { if (!dirty) return; dirty = false; try { saveJson(FILE, st); } catch (e) { console.error("[airstats] save failed:", e.message); } };

  /* ---- South African clock ---- */
  function saNow(t) {
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(new Date(t || Date.now())).map((x) => [x.type, x.value]));
      return { date: p.year + "-" + p.month + "-" + p.day, min: Number(p.hour) * 60 + Number(p.minute) };
    } catch (_) {
      const d = new Date((t || Date.now()) + 2 * 3600 * 1000);   // SA is UTC+2 all year
      return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
    }
  }
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const utc = (date) => { const [y, m, d] = date.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
  const addDays = (date, n) => { const d = utc(date); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const dow = (date) => utc(date).getUTCDay();   // 0 = Sunday
  const toMin = (t) => { const [hh, mm] = String(t || "0:0").split(":").map(Number); return (hh || 0) * 60 + (mm || 0); };

  function planFor(date) {   // the current schedule for that weekday
    const c = getContent() || {}, d = dow(date);
    const list = (d === 0 ? c.showsSunday : d === 6 ? c.showsSaturday : c.showsWeekday) || [];
    return list.filter((s) => s && s.show && !SKIP_HOSTS.includes(String(s.host || "").trim().toLowerCase()))
      .map((s) => ({ start: s.start, end: s.end, show: s.show, host: s.host || "" }));
  }
  function dayRec(date) {
    let d = st.days[date];
    if (!d) { d = st.days[date] = { plan: planFor(date), m: {} }; dirty = true; }
    return d;
  }

  /* ---- sampling ---- */
  function tick() {
    const now = saNow();
    if (!st.since) { st.since = { date: now.date, min: now.min }; dirty = true; }
    const d = dayRec(now.date);
    if (isOnAir()) {
      const k = String(now.min), who = liveName() || "";
      if (d.m[k] === undefined || (who && !d.m[k])) { d.m[k] = who; dirty = true; }
    }
  }
  function prune() {
    const cutoff = addDays(saNow().date, -KEEP_DAYS);
    for (const k of Object.keys(st.days)) if (k < cutoff) { delete st.days[k]; dirty = true; }
  }
  setTimeout(tick, 5000);
  setInterval(tick, 30 * 1000);
  setInterval(save, 60 * 1000);
  setInterval(prune, 6 * 3600 * 1000);

  /* Shows were edited: today's (and later) plan follows the new schedule. Past days keep theirs. */
  function scheduleChanged() {
    const today = saNow().date;
    for (const k of Object.keys(st.days)) if (k >= today) { st.days[k].plan = planFor(k); dirty = true; }
    save();
  }

  /* ---- judging one slot ---- */
  function slotResult(date, s, now) {
    const a = toMin(s.start), b = toMin(s.end);
    const wraps = !(a < b);
    const parts = wraps ? [[date, a, 1440], [addDays(date, 1), 0, b]] : [[date, a, b]];
    let mins = 0; const who = {};
    for (const [dt, from, to] of parts) {
      const m = (st.days[dt] && st.days[dt].m) || {};
      for (const k of Object.keys(m)) {
        const n = Number(k);
        if (n >= from && n < to) { mins++; if (m[k]) who[m[k]] = (who[m[k]] || 0) + 1; }
      }
    }
    const endDate = wraps ? addDays(date, 1) : date, endMin = wraps ? b : b;
    const startKey = date + " " + String(a).padStart(4, "0");
    const endKey = endDate + " " + String(endMin).padStart(4, "0");
    const nowKey = now.date + " " + String(now.min).padStart(4, "0");
    const sinceKey = st.since ? st.since.date + " " + String(st.since.min).padStart(4, "0") : nowKey;
    let status;
    if (mins >= AIRED_MIN) status = "aired";
    else if (nowKey < startKey) status = "upcoming";
    else if (nowKey < endKey) status = "onnow";          // in its slot right now, not yet 15 min live
    else if (endKey <= sinceKey) status = "untracked";   // ended before tracking began
    else status = "missed";
    const top = Object.entries(who).sort((x, y) => y[1] - x[1])[0];
    return { start: s.start, end: s.end, show: s.show, host: s.host, status, mins,
      who: top ? top[0] : (mins ? "Outside studio (e.g. Miradio)" : "") };
  }

  async function onHttp(req, res, url, p) {
    if (p === "/api/airstats" && req.method === "POST") {
      const body = await readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!u || !canManage(u.role)) { sendJson(res, 403, { ok: false, error: "Not authorized." }); return true; }
      tick();
      const now = saNow();
      let from = DATE_RE.test(String(body.from)) ? String(body.from) : now.date;
      let to = DATE_RE.test(String(body.to)) ? String(body.to) : from;
      if (to < from) [from, to] = [to, from];
      const sinceDate = st.since ? st.since.date : now.date;
      const days = [];
      for (let d = from, i = 0; d <= to && i < MAX_RANGE; d = addDays(d, 1), i++) {
        if (d < sinceDate) { days.push({ date: d, dow: dow(d), tracked: false, slots: [] }); continue; }
        const rec = st.days[d];
        const plan = rec ? rec.plan : planFor(d);
        const noData = !rec && d < now.date;   // the server was off for the whole day
        days.push({ date: d, dow: dow(d), tracked: true, noData,
          slots: plan.map((s) => { const r = slotResult(d, s, now); if (noData && r.status === "missed") r.status = "nodata"; return r; })
            .sort((x, y) => toMin(x.start) - toMin(y.start)) });
      }
      sendJson(res, 200, { ok: true, today: now.date, since: st.since, airedMin: AIRED_MIN, days });
      return true;
    }
    return false;
  }

  return { onHttp, scheduleChanged };
};
