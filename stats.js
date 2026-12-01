/* ============================================================
   Ramatlabama FM — Show Stats tab (managers)
   Day / Week / Month views of which scheduled shows aired and which didn't.
   Server side: server/airstats.js (POST /api/airstats { token, from, to })
   ============================================================ */
(function () {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const utc = (date) => { const [y, m, d] = date.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
  const iso = (d) => d.toISOString().slice(0, 10);
  const addDays = (date, n) => { const d = utc(date); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
  const nice = (date) => { const d = utc(date); return DAY[d.getUTCDay()] + " " + d.getUTCDate() + " " + MON[d.getUTCMonth()]; };
  const STATUS = {
    aired:     { sym: "✓", label: "Aired", cls: "st-aired" },
    missed:    { sym: "✗", label: "Did not air", cls: "st-missed" },
    onnow:     { sym: "●", label: "On now", cls: "st-onnow" },
    upcoming:  { sym: "·", label: "Upcoming", cls: "st-wait" },
    untracked: { sym: "–", label: "Before tracking", cls: "st-wait" },
    nodata:    { sym: "?", label: "Server was off", cls: "st-wait" },
  };

  let token = "", view = "day", date = "", today = "", busy = 0;

  function range() {
    if (view === "day") return [date, date];
    if (view === "week") { const back = (utc(date).getUTCDay() + 6) % 7; const mon = addDays(date, -back); return [mon, addDays(mon, 6)]; }
    const d = utc(date), first = iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)));
    return [first, iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)))];
  }
  function step(n) {
    if (view === "day") date = addDays(date, n);
    else if (view === "week") date = addDays(date, 7 * n);
    else { const d = utc(date); date = iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1))); }
    load();
  }

  async function load() {
    const [from, to] = range();
    byId("statsDate").value = date;
    const my = ++busy;
    byId("statsState").textContent = "Loading…";
    try {
      const r = await fetch("/api/airstats", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, from, to }) });
      const j = await r.json();
      if (my !== busy) return;
      if (!r.ok || !j.ok) { byId("statsState").textContent = j.error || "Couldn't load the stats."; return; }
      byId("statsState").textContent = "";
      today = j.today;
      const since = j.since ? nice(j.since.date) + " " + String(Math.floor(j.since.min / 60)).padStart(2, "0") + ":" + String(j.since.min % 60).padStart(2, "0") : "today";
      byId("statsHint").textContent = "A show counts as aired when the station was live on Famcast (from the desk or an outside studio like Miradio) for at least "
        + j.airedMin + " minutes in its time slot. Tracking started " + since + " (SA time). Auto DJ slots are left out.";
      summary(j.days);
      if (view === "day") drawDay(j.days[0]);
      else if (view === "week") drawWeek(j.days);
      else drawMonth(j.days);
    } catch (_) { if (my === busy) byId("statsState").textContent = "Can't reach the server."; }
  }

  /* ---- views: cards, no tables (they work the same on a phone) ----
     Day: one card per show with a green (aired) / red (did not air) circle.
     Week / Month: one card per show with the counts of aired and not-aired. */
  const fmtMins = (m) => (m >= 60 ? Math.floor(m / 60) + " h " + (m % 60) + " min" : m + " min");
  const dot = (status) => `<span class="sdot ${(STATUS[status] || STATUS.upcoming).cls}" aria-hidden="true"></span>`;

  function summary(days) {
    let aired = 0, missed = 0;
    days.forEach((d) => d.slots.forEach((s) => { if (s.status === "aired") aired++; else if (s.status === "missed") missed++; }));
    const judged = aired + missed;
    byId("statsSummary").innerHTML = judged
      ? `<div class="scount st-aired"><span class="sdot st-aired"></span><b>${aired}</b> aired</div>
         <div class="scount st-missed"><span class="sdot st-missed"></span><b>${missed}</b> did not air</div>
         <div class="scount"><b>${Math.round((aired / judged) * 100)}%</b> on air</div>`
      : "";
  }

  function drawDay(d) {
    const body = byId("statsBody");
    if (!d) { body.innerHTML = ""; return; }
    const head = `<h3 class="stats-day">${esc(nice(d.date))}${d.date === today ? " · today" : ""}</h3>`;
    if (!d.tracked) { body.innerHTML = head + '<p class="edit-empty">This day is before tracking started.</p>'; return; }
    if (!d.slots.length) { body.innerHTML = head + '<p class="edit-empty">No shows were scheduled on this day.</p>'; return; }
    body.innerHTML = head + `<div class="scards">${d.slots.map((s) => {
      const x = STATUS[s.status] || STATUS.upcoming;
      const live = s.mins ? `Live ${fmtMins(s.mins)}${s.who ? " · " + esc(s.who) : ""}` : "";
      return `<div class="scard">
        ${dot(s.status)}
        <div class="scard-main">
          <div class="scard-title">${esc(s.show)}</div>
          <div class="scard-sub">${esc(s.start)}–${esc(s.end)}${s.host ? " · " + esc(s.host) : ""}</div>
          ${live ? `<div class="scard-sub">${live}</div>` : ""}
        </div>
        <span class="scard-status ${x.cls}">${x.label}</span>
      </div>`; }).join("")}</div>
      <p class="edit-hint stats-key">${dot("aired")} Aired ${dot("missed")} Did not air ${dot("onnow")} On now ${dot("upcoming")} Upcoming / not tracked</p>`;
  }

  // Week and Month: counts per show, plus the days it did not air.
  function drawCounts(days, heading) {
    const body = byId("statsBody");
    const per = new Map();
    days.forEach((d) => d.slots.forEach((s) => {
      const p = per.get(s.show) || { show: s.show, host: s.host, aired: 0, missed: 0, mins: 0, missedOn: [] };
      if (s.status === "aired") p.aired++;
      if (s.status === "missed") { p.missed++; p.missedOn.push(d.date); }
      p.mins += s.mins;
      per.set(s.show, p);
    }));
    const rows = [...per.values()].sort((a, b) => b.missed - a.missed || b.aired - a.aired || a.show.localeCompare(b.show));
    if (!rows.length) { body.innerHTML = `<h3 class="stats-day">${esc(heading)}</h3><p class="edit-empty">No tracked shows in this period.</p>`; return; }
    body.innerHTML = `<h3 class="stats-day">${esc(heading)}</h3><div class="scards">${rows.map((p) => `
      <div class="scard scard-counts">
        <div class="scard-main">
          <div class="scard-title">${esc(p.show)}</div>
          <div class="scard-sub">${esc(p.host)}${p.mins ? " · live " + fmtMins(p.mins) + " in total" : ""}</div>
          ${p.missedOn.length ? `<div class="scard-days"><span>Did not air:</span> ${p.missedOn.map((x) => `<button type="button" class="stat-day" data-d="${x}">${esc(nice(x))}</button>`).join("")}</div>` : ""}
        </div>
        <div class="scard-nums">
          <div class="snum" title="Aired"><span class="sdot st-aired"></span><b>${p.aired}</b><small>aired</small></div>
          <div class="snum" title="Did not air"><span class="sdot st-missed"></span><b>${p.missed}</b><small>did not air</small></div>
        </div>
      </div>`).join("")}</div>
      <p class="edit-hint stats-key">Tap a date to see that day.</p>`;
    body.querySelectorAll(".stat-day").forEach((b) => { b.onclick = () => { date = b.dataset.d; setView("day"); }; });
  }
  function drawWeek(days) { drawCounts(days, "Week of " + nice(days[0].date) + " – " + nice(days[days.length - 1].date)); }
  function drawMonth(days) { const d0 = utc(days[0].date); drawCounts(days, MON[d0.getUTCMonth()] + " " + d0.getUTCFullYear()); }

  function setView(v) {
    view = v;
    document.querySelectorAll(".stats-view").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
    load();
  }
  document.querySelectorAll(".stats-view").forEach((b) => { b.onclick = () => setView(b.dataset.view); });
  byId("statsPrev").onclick = () => step(-1);
  byId("statsNext").onclick = () => step(1);
  byId("statsToday").onclick = () => { date = today; load(); };
  byId("statsDate").onchange = (e) => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) { date = e.target.value; load(); } };
  const tab = document.querySelector('.ptab[data-tab="stats"]');
  if (tab) tab.addEventListener("click", () => { if (token) load(); });

  function saToday() {
    try { return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
    catch (_) { return iso(new Date(Date.now() + 2 * 3600 * 1000)); }
  }
  window.RFM_STATS = { start(t) { token = t; date = today = saToday(); load(); } };
})();
