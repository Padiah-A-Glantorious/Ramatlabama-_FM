/* ============================================================
   Ramatlabama FM — Settings → Policy Documents
   Members read each PDF (drawn with the same PDF.js the Meeting Room uses) and tick that
   they accept it. Elevated accounts (HR, CEO) and the God Admin upload / remove documents
   and see who has accepted each one. Server side: server/policies.js
   ============================================================ */
(function () {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const when = (t) => { try { return new Intl.DateTimeFormat("en-ZA", { timeZone: "Africa/Johannesburg", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t)); } catch (_) { return new Date(t).toLocaleString(); } };
  const size = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");

  let token = "", manager = false, docs = [], openId = "";
  const post = async (url, body) => {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || "Something went wrong.");
    return j;
  };
  const state = (text, ok) => { const el = byId("polState"); if (!el) return; el.textContent = text || ""; el.style.color = ok === false ? "#ff6b5e" : ok ? "#7ee0a1" : ""; };

  /* ---- Settings sub-tabs: Account | Policy Documents ---- */
  function showSub(sub) {
    document.querySelectorAll(".set-sub").forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
    byId("setAccount").hidden = sub !== "account";
    byId("setPolicies").hidden = sub !== "policies";
    if (sub === "policies") load();
  }
  document.querySelectorAll(".set-sub").forEach((b) => { b.onclick = () => showSub(b.dataset.sub); });
  // Re-check for new documents whenever Settings is opened.
  const setTab = document.querySelector('.ptab[data-tab="settings"]');
  if (setTab) setTab.addEventListener("click", () => { if (token) load(); });

  async function load() {
    try { apply(await post("/api/policies/list", {})); } catch (_) {}
  }
  function apply(j) {
    docs = j.docs || []; manager = !!j.canManage;
    render();
    const todo = docs.filter((d) => !d.acceptedAt).length;
    ["policyBadge", "policyBadge2"].forEach((id) => { const b = byId(id); if (b) b.textContent = todo ? String(todo) : ""; });
    if (openId && !docs.some((d) => d.id === openId)) closeViewer();
    else if (openId) renderAccept();
  }

  function render() {
    const wrap = byId("polList"); if (!wrap) return;
    if (!docs.length) { wrap.innerHTML = '<p class="edit-empty">No policy documents yet.</p>'; return; }
    wrap.innerHTML = "";
    docs.forEach((d) => {
      const row = document.createElement("div");
      row.className = "pol-row" + (d.id === openId ? " open" : "");
      const mine = d.acceptedAt
        ? `<span class="pol-ok">✓ You accepted on ${esc(when(d.acceptedAt))}</span>`
        : `<span class="pol-todo">● Not accepted yet</span>`;
      let admin = "";
      if (manager && d.members) {
        const yes = d.members.filter((m) => m.acceptedAt), no = d.members.filter((m) => !m.acceptedAt);
        admin = `<details class="pol-who"><summary>${d.acceptedCount} of ${d.memberCount} members accepted</summary>
          <div class="pol-who-cols">
            <div><b>Accepted</b>${yes.length ? yes.map((m) => `<div>✓ ${esc(m.name)} <small>${esc(when(m.acceptedAt))}</small></div>`).join("") : '<div class="edit-empty">Nobody yet.</div>'}</div>
            <div><b>Not yet</b>${no.length ? no.map((m) => `<div class="pol-todo">● ${esc(m.name)}${m.title ? " <small>" + esc(m.title) + "</small>" : ""}</div>`).join("") : '<div class="edit-empty">Everyone has accepted.</div>'}</div>
          </div></details>`;
      }
      row.innerHTML = `<div class="pol-main">
          <div><div class="pol-title">📄 ${esc(d.title)}</div>
            <div class="member-sub">Added ${esc(when(d.ts))} by ${esc(d.byName)} · ${esc(size(d.size))}</div>
            ${mine}</div>
          <div class="pol-btns">
            <button type="button" class="add-btn pol-read">${d.id === openId ? "Reading" : "📖 Read"}</button>
            ${manager ? '<button type="button" class="row-del pol-del" title="Remove this document">✕</button>' : ""}
          </div>
        </div>${admin}`;
      row.querySelector(".pol-read").onclick = () => openDoc(d.id);
      const del = row.querySelector(".pol-del");
      if (del) del.onclick = async () => {
        if (!confirm("Remove “" + d.title + "”? Everyone's acceptance of it is removed too.")) return;
        try { apply(await post("/api/policies/delete", { id: d.id })); state("Removed.", true); } catch (e) { state(e.message, false); }
      };
      wrap.appendChild(row);
    });
  }

  /* ---- reading a document ---- */
  const PDFJS = "assets/pdfjs-3.11.174/";
  let pdfLib = null, job = 0;
  function loadPdfLib() {
    if (pdfLib) return pdfLib;
    pdfLib = new Promise((resolve, reject) => {
      const ready = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + "pdf.worker.min.js"; resolve(window.pdfjsLib); };
      if (window.pdfjsLib) return ready();
      const s = document.createElement("script");
      s.src = PDFJS + "pdf.min.js";
      s.onload = () => (window.pdfjsLib ? ready() : (pdfLib = null, reject(new Error("PDF reader missing"))));
      s.onerror = () => { pdfLib = null; reject(new Error("PDF reader didn't load")); };
      document.head.appendChild(s);
    });
    return pdfLib;
  }
  const fileUrl = (d) => "/api/policies/file/" + encodeURIComponent(d.id) + "?t=" + encodeURIComponent(token);

  async function openDoc(id) {
    const d = docs.find((x) => x.id === id); if (!d) return;
    openId = id; render();
    const box = byId("polViewer"); box.hidden = false;
    byId("polViewTitle").textContent = "📄 " + d.title;
    byId("polOpen").href = fileUrl(d);
    renderAccept();
    const pages = byId("polPages");
    pages.innerHTML = '<p class="edit-empty">Loading the document…</p>';
    box.scrollIntoView({ behavior: "smooth", block: "start" });
    const my = ++job;
    try {
      const lib = await loadPdfLib();
      const doc = await lib.getDocument({ url: fileUrl(d) }).promise;
      if (my !== job) { doc.destroy(); return; }
      pages.innerHTML = "";
      const width = Math.max(280, pages.clientWidth - 2);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        if (my !== job) { doc.destroy(); return; }
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: (width / base.width) * dpr });
        const c = document.createElement("canvas");
        c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
        c.style.width = "100%"; c.className = "pol-page";
        pages.appendChild(c);
        await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
      }
      doc.destroy();
    } catch (_) {
      if (my === job) pages.innerHTML = '<p class="edit-empty">The document couldn\'t be shown here. Press “↗ Open” to read it.</p>';
    }
  }
  function closeViewer() { openId = ""; job++; byId("polViewer").hidden = true; byId("polPages").innerHTML = ""; }

  function renderAccept() {
    const d = docs.find((x) => x.id === openId); const box = byId("polAccept"); if (!d || !box) return;
    if (d.acceptedAt) { box.innerHTML = `<p class="pol-ok">✓ You accepted this document on ${esc(when(d.acceptedAt))}.</p>`; return; }
    box.innerHTML = `<label class="pol-check"><input type="checkbox" id="polTick" /> I have read this document and I accept its terms and conditions.</label>
      <div class="save-row"><button type="button" class="btn-primary" id="polAcceptBtn" disabled>✓ Accept</button><span class="save-state" id="polAcceptState"></span></div>`;
    byId("polTick").onchange = (e) => { byId("polAcceptBtn").disabled = !e.target.checked; };
    byId("polAcceptBtn").onclick = async () => {
      byId("polAcceptBtn").disabled = true;
      try { apply(await post("/api/policies/accept", { id: d.id })); }
      catch (e) { byId("polAcceptState").textContent = e.message; byId("polAcceptBtn").disabled = false; }
    };
  }

  /* ---- upload (Elevated / God Admin) ---- */
  const form = byId("polForm");
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    const f = byId("polFile").files[0];
    if (!f) return state("Choose a PDF first.", false);
    if (!/\.pdf$/i.test(f.name) && f.type !== "application/pdf") return state("That isn't a PDF.", false);
    if (f.size > 15 * 1024 * 1024) return state("The PDF is too big (max 15 MB).", false);
    state("Uploading…");
    try {
      const r = await fetch("/api/policies/upload", { method: "POST", body: f, headers: {
        "Content-Type": "application/pdf", "X-Token": token,
        "X-Title": encodeURIComponent(byId("polTitle").value.trim()), "X-Name": encodeURIComponent(f.name) } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) return state(j.error || "Upload failed.", false);
      form.reset(); apply(j); state("✓ Uploaded. Members can read and accept it now.", true);
    } catch (_) { state("Can't reach the server.", false); }
  };

  window.RFM_POLICIES = { start(t) { token = t; load(); } };
})();
