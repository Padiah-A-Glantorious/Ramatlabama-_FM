/* ============================================================
   Ramatlabama FM — Policy Documents
   Elevated accounts (HR, the CEO) and the God Admin upload PDFs. Every member reads them
   under Settings → Policy Documents and ticks "I have read and accept". Managers see who
   has accepted each document and who hasn't.
   Files: DATA_DIR/policies/*.pdf and DATA_DIR/policies.json
     { docs: [{ id, file, title, name, size, by, byName, ts }], accepts: { docId: { userId: ts } } }
   ============================================================ */
const fs = require("fs");
const path = require("path");

module.exports = function setupPolicies(h) {
  const { DATA_DIR, loadJson, saveJson, getUsers, userFromToken, canManage, sanitize, rid, readBody, readRaw, sendJson } = h;

  const DIR = path.join(DATA_DIR, "policies");
  const FILE = path.join(DATA_DIR, "policies.json");
  const MAX_BYTES = 15 * 1024 * 1024;
  const MAX_DOCS = 100;
  try { fs.mkdirSync(DIR, { recursive: true }); } catch (_) {}

  let st = loadJson(FILE, { docs: [], accepts: {} });
  if (!Array.isArray(st.docs)) st.docs = [];
  if (!st.accepts || typeof st.accepts !== "object") st.accepts = {};
  st.docs = st.docs.filter((d) => { try { return fs.existsSync(path.join(DIR, d.file)); } catch (_) { return false; } });
  const save = () => { try { saveJson(FILE, st); } catch (e) { console.error("[policies] save failed:", e.message); } };

  function docView(d, u) {
    const acc = st.accepts[d.id] || {};
    const v = { id: d.id, title: d.title, name: d.name, size: d.size, byName: d.byName, ts: d.ts, acceptedAt: acc[u.id] || 0 };
    if (canManage(u.role)) {
      // Everyone on the team, accepted first (newest first), then those still to accept.
      v.members = getUsers().map((x) => ({ id: x.id, name: x.name, title: x.title || "", acceptedAt: acc[x.id] || 0 }))
        .sort((a, b) => (b.acceptedAt - a.acceptedAt) || String(a.name).localeCompare(String(b.name)));
      v.acceptedCount = v.members.filter((m) => m.acceptedAt).length;
      v.memberCount = v.members.length;
    }
    return v;
  }
  const listFor = (u) => ({ ok: true, canManage: canManage(u.role), docs: st.docs.map((d) => docView(d, u)) });
  const authBody = (body) => (body && body.token ? userFromToken(String(body.token)) : null);

  async function onHttp(req, res, url, p) {
    if (p === "/api/policies/list" && req.method === "POST") {
      const u = authBody(await readBody(req));
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      sendJson(res, 200, listFor(u)); return true;
    }

    /* upload a PDF (raw body): God Admin / Elevated only */
    if (p === "/api/policies/upload" && req.method === "POST") {
      const u = userFromToken(String(req.headers["x-token"] || ""));
      if (!u || !canManage(u.role)) { req.resume(); sendJson(res, 403, { ok: false, error: "Only Elevated accounts can upload policy documents." }); return true; }
      if (st.docs.length >= MAX_DOCS) { req.resume(); sendJson(res, 400, { ok: false, error: "There are already " + MAX_DOCS + " documents. Remove old ones first." }); return true; }
      const buf = await readRaw(req, MAX_BYTES);
      if (!buf) { sendJson(res, 413, { ok: false, error: "The PDF is too big (max 15 MB)." }); return true; }
      if (buf.slice(0, 5).toString("latin1") !== "%PDF-") { sendJson(res, 400, { ok: false, error: "That isn't a PDF file." }); return true; }
      let title = "", name = "Policy.pdf";
      try { title = sanitize(decodeURIComponent(String(req.headers["x-title"] || "")), 100).trim(); } catch (_) {}
      try { name = sanitize(decodeURIComponent(String(req.headers["x-name"] || "")), 100).trim() || name; } catch (_) {}
      if (!title) title = name.replace(/\.pdf$/i, "");
      const id = "pol" + Date.now().toString(36) + rid(3);
      const file = id + ".pdf";
      try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(path.join(DIR, file), buf); }
      catch (e) { console.error("[policies] write failed:", e.message); sendJson(res, 500, { ok: false, error: "Could not save the PDF (" + (e.code || "unknown") + ")." }); return true; }
      st.docs.unshift({ id, file, title, name, size: buf.length, by: u.id, byName: sanitize(u.name, 40), ts: Date.now() });
      save();
      sendJson(res, 200, listFor(u)); return true;
    }

    /* remove a document (and its acceptances) */
    if (p === "/api/policies/delete" && req.method === "POST") {
      const body = await readBody(req);
      const u = authBody(body);
      if (!u || !canManage(u.role)) { sendJson(res, 403, { ok: false, error: "Not authorized." }); return true; }
      const d = st.docs.find((x) => x.id === String(body.id));
      if (d) {
        try { fs.unlinkSync(path.join(DIR, path.basename(d.file))); } catch (_) {}
        st.docs = st.docs.filter((x) => x !== d);
        delete st.accepts[d.id];
        save();
      }
      sendJson(res, 200, listFor(u)); return true;
    }

    /* a member accepts a document (once; it can't be undone) */
    if (p === "/api/policies/accept" && req.method === "POST") {
      const body = await readBody(req);
      const u = authBody(body);
      if (!u) { sendJson(res, 401, { ok: false, error: "Log in again." }); return true; }
      const d = st.docs.find((x) => x.id === String(body.id));
      if (!d) { sendJson(res, 404, { ok: false, error: "That document was removed." }); return true; }
      const acc = st.accepts[d.id] || (st.accepts[d.id] = {});
      if (!acc[u.id]) { acc[u.id] = Date.now(); save(); }
      sendJson(res, 200, listFor(u)); return true;
    }

    /* the PDF itself, for any logged-in member */
    if (p.startsWith("/api/policies/file/") && req.method === "GET") {
      const u = userFromToken(String(url.searchParams.get("t") || ""));
      if (!u) { res.writeHead(403); res.end("Forbidden"); return true; }
      const d = st.docs.find((x) => x.id === p.slice("/api/policies/file/".length));
      if (!d) { res.writeHead(404); res.end("Not found"); return true; }
      fs.readFile(path.join(DIR, path.basename(d.file)), (e, data) => {
        if (e) { res.writeHead(404); return res.end("Not found"); }
        res.writeHead(200, {
          "Content-Type": "application/pdf", "Cache-Control": "private, no-store",
          "Content-Disposition": "inline; filename=\"" + String(d.name).replace(/[^\w .()-]/g, "_") + "\"",
        });
        res.end(data);
      });
      return true;
    }
    return false;
  }

  return { onHttp };
};
