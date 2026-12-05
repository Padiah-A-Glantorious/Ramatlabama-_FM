/* ============================================================
   Ramatlabama FM — Shows tab → 🔑 Who can go live (God Admin only)
   Click a show name, pick a person, then "Assign presenter" or "Authorize override".
   Server side: server/liveaccess.js
   ============================================================ */
(function () {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let token = "", shows = [], members = [], open = "";

  const state = (text, ok) => { const el = byId("accessState"); el.textContent = text || ""; el.style.color = ok === false ? "#ff6b5e" : ok ? "#7ee0a1" : ""; };
  async function call(url, body) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || "Something went wrong.");
    shows = j.shows || []; members = j.members || [];
    render();
  }
  const load = () => call("/api/liveaccess/list", {}).catch((e) => state(e.message, false));

  function render() {
    const wrap = byId("accessShows");
    if (!shows.length) { wrap.innerHTML = '<p class="edit-empty">No shows yet. Add and save shows above first.</p>'; byId("accessPanel").hidden = true; return; }
    wrap.innerHTML = "";
    shows.forEach((s) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "access-show" + (s.name === open ? " active" : "") + (s.owners.length ? " locked" : "");
      b.innerHTML = `<span>${esc(s.name)}</span><small>${s.owners.length ? "🔒 " + esc(s.owners.map((o) => o.name).join(", ")) : "Open to everyone"}${s.overrides.length ? " · 🔑 " + s.overrides.length : ""}</small>`;
      b.onclick = () => { open = s.name; render(); byId("accessPanel").scrollIntoView({ behavior: "smooth", block: "nearest" }); };
      wrap.appendChild(b);
    });
    const s = shows.find((x) => x.name === open);
    byId("accessPanel").hidden = !s;
    if (!s) return;
    byId("accessShowName").textContent = s.name;
    byId("accessShowTimes").textContent = s.times.join(" · ") + (s.host ? " · Presenter in the schedule: " + s.host : "");
    // Presenters come from the schedule automatically: shown, not editable here.
    byId("accessOwners").innerHTML = s.owners.length
      ? s.owners.map((p) => `<span class="access-chip auto">🔒 ${esc(p.name)}</span>`).join("")
      : `<span class="edit-empty">${esc(s.host ? "“" + s.host + "” doesn't match any member's name, so anyone can go live on this show." : "No presenter in the schedule, so anyone can go live on this show.")}</span>`;
    chips("accessOverrides", s.overrides, "overrides", "Nobody else is authorized.");
    const taken = new Set([...s.owners, ...s.overrides].map((x) => x.id));
    byId("accessOverridePick").innerHTML = '<option value="">Choose a person…</option>'
      + members.filter((m) => !taken.has(m.id)).map((m) => `<option value="${esc(m.id)}">${esc(m.name)}${m.title ? " · " + esc(m.title) : ""}</option>`).join("");
  }
  function chips(id, list, which, empty) {
    const box = byId(id);
    if (!list.length) { box.innerHTML = `<span class="edit-empty">${esc(empty)}</span>`; return; }
    box.innerHTML = list.map((p) => `<span class="access-chip">${esc(p.name)}<button type="button" title="Remove" data-id="${esc(p.id)}">✕</button></span>`).join("");
    box.querySelectorAll("button").forEach((b) => {
      b.onclick = async () => {
        const name = b.parentElement.firstChild.textContent;
        if (!confirm("Remove " + name + " from " + open + "?")) return;
        try { await call("/api/liveaccess/set", { show: open, list: which, id: b.dataset.id, on: false }); state("✓ Removed.", true); }
        catch (e) { state(e.message, false); }
      };
    });
  }
  async function add(which, pickId) {
    const id = byId(pickId).value;
    if (!open) return;
    if (!id) return state("Choose a person first.", false);
    try {
      await call("/api/liveaccess/set", { show: open, list: which, id, on: true });
      const m = members.find((x) => x.id === id);
      state("✓ " + (m ? m.name : "They") + (which === "owners" ? " is a presenter of " : " may now go live on ") + open + ".", true);
    } catch (e) { state(e.message, false); }
  }
  byId("accessOverrideAdd").onclick = () => add("overrides", "accessOverridePick");
  // Reload when the Shows tab opens, and after the schedule is saved (names may change).
  const tab = document.querySelector('.ptab[data-tab="shows"]');
  if (tab) tab.addEventListener("click", () => { if (token) load(); });
  const saveBtn = byId("saveShows");
  if (saveBtn) saveBtn.addEventListener("click", () => setTimeout(() => { if (token) load(); }, 1500));

  window.RFM_ACCESS = { start(t) { token = t; load(); } };
})();
