/* ============================================================
   Ramatlabama FM — who may GO LIVE in which timeslot
   Each show (by name) can have presenter accounts assigned, plus "overrides": other
   people the God Admin has authorised to go live on that show. Only the God Admin
   edits this, and the God Admin can go live at any time.
   Rules for GO LIVE from the portal desk (outside studios like Miradio can't be checked):
     - God Admin: always.
     - No show scheduled now, or the show has no presenter assigned: anyone.
     - Otherwise: only the show's presenters and the people authorised for it.
   File: DATA_DIR/liveaccess.json  { shows: { "<show name, lower case>": { owners: [ids], overrides: [ids] } } }
   ============================================================ */
const path = require("path");

module.exports = function setupLiveAccess(h) {
  const { DATA_DIR, loadJson, saveJson, getContent, getUsers, userFromToken, readBody, sendJson } = h;
  const FILE = path.join(DATA_DIR, "liveaccess.json");
  let st = loadJson(FILE, { shows: {} });
  if (!st.shows || typeof st.shows !== "object") st.shows = {};
  const save = () => { try { saveJson(FILE, st); } catch (e) { console.error("[liveaccess] save failed:", e.message); } };

  const key = (name) => String(name || "").trim().toLowerCase();
  const isGod = (u) => !!u && u.role === "god";
  const nameOf = (id) => { const u = getUsers().find((x) => x.id === id); return u ? u.name : ""; };
  const entry = (name) => st.shows[key(name)] || { owners: [], overrides: [] };

  /* ---- South African clock at any moment ---- */
  function saAt(t) {
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Johannesburg", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
      return { dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday), min: Number(p.hour) * 60 + Number(p.minute) };
    } catch (_) {
      const d = new Date(t + 2 * 3600 * 1000);   // SA is UTC+2 all year
      return { dow: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
    }
  }
  const toMin = (s) => { const [a, b] = String(s || "0:0").split(":").map(Number); return (a || 0) * 60 + (b || 0); };
  const inSlot = (m, s) => { const a = toMin(s.start), b = toMin(s.end); return a < b ? m >= a && m < b : m >= a || m < b; };

  /* the scheduled show at time t (ms), or null */
  function slotAt(t) {
    const c = getContent() || {}, now = saAt(t);
    const list = (now.dow === 0 ? c.showsSunday : now.dow === 6 ? c.showsSaturday : c.showsWeekday) || [];
    const s = list.find((x) => x && x.show && inSlot(now.min, x));
    return s ? { show: s.show, host: s.host || "", start: s.start, end: s.end } : null;
  }
  /* ---- Automatic: a show's presenters are the members whose name matches the
     "Presenter" written for that slot in the Shows schedule. No manual list.
     "DJ Kagiso" matches the member "Kagiso Molefe"; "Neli & Thabo" matches both;
     "Auto DJ", "Station Desk", "The Breakfast Crew" match nobody, so those slots stay open. */
  const TITLES = new Set(["dj", "mc", "mr", "mrs", "ms", "miss", "dr", "pastor", "prophet", "apostle", "bishop", "rev", "reverend", "the", "sister", "brother", "ps"]);
  const words = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w && !TITLES.has(w));
  function autoOwners(host) {
    const parts = String(host || "").split(/\s*(?:&|,|\/|\+|\band\b|\bwith\b)\s*/i).map(words).filter((p) => p.length);
    if (!parts.length) return [];
    const ids = new Set();
    for (const u of getUsers()) {
      const nw = words(u.name);
      if (!nw.length) continue;
      // every word the schedule uses must be in the member's name (e.g. "Kagiso" ⊂ "Kagiso Molefe"),
      // or the member's whole name appears in the schedule text
      if (parts.some((p) => p.every((w) => nw.includes(w)) || nw.every((w) => p.includes(w)))) ids.add(u.id);
    }
    return [...ids];
  }
  const ownersOf = (slot) => [...new Set([...autoOwners(slot.host), ...entry(slot.show).owners])];
  function presentersOf(slot) { return ownersOf(slot).map(nameOf).filter(Boolean); }
  /* May user u go live at time t? -> { ok, slot, reason } */
  function check(u, t) {
    t = t || Date.now();
    const slot = slotAt(t);
    if (isGod(u)) return { ok: true, slot };
    if (!slot) return { ok: true, slot };
    const owners = ownersOf(slot);
    if (!owners.length) return { ok: true, slot };            // the slot's presenter isn't a member: open slot
    if (u && (owners.includes(u.id) || entry(slot.show).overrides.includes(u.id))) return { ok: true, slot };
    const who = presentersOf(slot).join(", ");
    return { ok: false, slot,
      reason: "You can't go live outside your timeslot. It's " + slot.start + "–" + slot.end + " now: " + slot.show
        + (who ? " (" + who + ")" : "") + ". Contact the Administrator if you need to go live on this show." };
  }
  function label(slot) {
    if (!slot) return "";
    const who = presentersOf(slot).join(", ") || slot.host;
    return slot.show + (who ? " with " + who : "") + " (" + slot.start + "–" + slot.end + ")";
  }

  /* ---- God Admin: view and edit ---- */
  function view() {
    const c = getContent() || {};
    const seen = new Map();
    const add = (list, day) => (list || []).forEach((s) => {
      if (!s || !s.show) return;
      const k = key(s.show);
      const v = seen.get(k) || { name: s.show, hosts: [], times: [], owners: new Set() };
      v.times.push(day + " " + s.start + "–" + s.end);
      if (s.host && !v.hosts.includes(s.host)) v.hosts.push(s.host);
      ownersOf({ show: s.show, host: s.host }).forEach((id) => v.owners.add(id));
      seen.set(k, v);
    });
    add(c.showsWeekday, "Mon–Fri"); add(c.showsSaturday, "Sat"); add(c.showsSunday, "Sun");
    const shows = [...seen.entries()].map(([k, v]) => {
      const e = st.shows[k] || { owners: [], overrides: [] };
      return { name: v.name, host: v.hosts.join(" / "), times: v.times,
        owners: [...v.owners].filter(nameOf).map((id) => ({ id, name: nameOf(id) })),
        overrides: e.overrides.filter(nameOf).map((id) => ({ id, name: nameOf(id) })) };
    });
    const members = getUsers().filter((x) => x.role !== "god").map((x) => ({ id: x.id, name: x.name, title: x.title || "" }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { ok: true, shows, members };
  }

  async function onHttp(req, res, url, p) {
    if (p === "/api/liveaccess/list" && req.method === "POST") {
      const body = await readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!isGod(u)) { sendJson(res, 403, { ok: false, error: "Only the God Admin can manage live access." }); return true; }
      sendJson(res, 200, view()); return true;
    }
    /* { token, show, list: "owners"|"overrides", id, on: true|false } */
    if (p === "/api/liveaccess/set" && req.method === "POST") {
      const body = await readBody(req);
      const u = body && body.token ? userFromToken(String(body.token)) : null;
      if (!isGod(u)) { sendJson(res, 403, { ok: false, error: "Only the God Admin can manage live access." }); return true; }
      const k = key(body.show), list = body.list === "owners" ? "owners" : "overrides", id = String(body.id || "");
      if (!k) { sendJson(res, 400, { ok: false, error: "Pick a show." }); return true; }
      if (!getUsers().some((x) => x.id === id)) { sendJson(res, 400, { ok: false, error: "Pick a person." }); return true; }
      const e = st.shows[k] || (st.shows[k] = { owners: [], overrides: [] });
      e[list] = e[list].filter((x) => x !== id);
      if (body.on) {
        e[list].push(id);
        const other = list === "owners" ? "overrides" : "owners";
        e[other] = e[other].filter((x) => x !== id);   // one role per person per show
      }
      if (!e.owners.length && !e.overrides.length) delete st.shows[k];
      save();
      sendJson(res, 200, view()); return true;
    }
    return false;
  }

  return { onHttp, check, slotAt, label };
};
