// Phone <-> computer sync. The phone holds the master copy of every item and drives everything: it asks this
// computer for its file list (/sync/manifest), then uploads, downloads and deletes files until both sides match.
// Every computer the phone meets keeps a full copy, so they all stay up to date through the phone.
//
// Who works on what: each item has item-NNN/owner.json naming the computer that does its AI work. The phone sets it
// (and moves it to another computer if the owner has been away a while), so two computers never work the same item.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Files that sync. Everything else (upright/, final/, contact sheets, error markers, run logs, settings) is per
// computer and gets rebuilt where needed.
const ITEM_FILE = /^item-(\d{3,})\/(photo-\d+\.jpg|note\.txt|draft\.json|inventory\.json|orientation\.json|orientation-check\.json|owner\.json)$/;
const GLOBAL_FILE = /^(_flyp-sync\.json|_sync\.json|_phone-view\.json)$/;
const allowed = (p) => typeof p === 'string' && (ITEM_FILE.test(p) || GLOBAL_FILE.test(p));

// This computer's identity lives outside the project folder, so copying the folder to a laptop doesn't clone it.
const identity = () => {
  const file = path.join(process.env.RESALE_HOME || path.join(os.homedir(), '.resale-hq'), 'pc.json');
  try { const me = JSON.parse(fs.readFileSync(file, 'utf8')); if (me.id) return me; } catch {}
  const me = { id: crypto.randomUUID(), name: os.hostname() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(me, null, 2));
  return me;
};

module.exports = function createSync({ inbox, onFile }) {
  const me = identity();
  const hashes = new Map(); // path -> { size, mtimeMs, md5 }, so unchanged files aren't re-read
  const md5Of = (buf) => crypto.createHash('md5').update(buf).digest('hex');

  const entry = (p) => {
    const full = path.join(inbox, p);
    let st;
    try { st = fs.statSync(full); } catch { return null; }
    if (!st.isFile()) return null;
    const mtimeMs = Math.round(st.mtimeMs);
    const c = hashes.get(p);
    if (c && c.size === st.size && c.mtimeMs === mtimeMs) return [st.size, mtimeMs, c.md5];
    let md5;
    try { md5 = md5Of(fs.readFileSync(full)); } catch { return null; }
    hashes.set(p, { size: st.size, mtimeMs, md5 });
    return [st.size, mtimeMs, md5];
  };

  const manifest = () => {
    const files = {};
    let dirs = [];
    try { dirs = fs.readdirSync(inbox); } catch {}
    for (const d of dirs) {
      if (GLOBAL_FILE.test(d)) { const e = entry(d); if (e) files[d] = e; continue; }
      if (!/^item-\d{3,}$/.test(d)) continue;
      let names = [];
      try { names = fs.readdirSync(path.join(inbox, d)); } catch {}
      for (const f of names) {
        const p = `${d}/${f}`;
        if (!ITEM_FILE.test(p)) continue;
        const e = entry(p);
        if (e) files[p] = e;
      }
    }
    const keys = Object.keys(files).sort();
    const etag = `"${md5Of(Buffer.from(keys.map((k) => `${k}:${files[k][2]}`).join('\n'))).slice(0, 16)}"`;
    return { etag, files };
  };

  // Deleted files go to inbox/_deleted (never removed outright); an item folder with no photos left goes there whole.
  const trash = (p) => {
    const full = path.join(inbox, p);
    if (!fs.existsSync(full)) return;
    const stamp = Date.now();
    const m = ITEM_FILE.exec(p);
    const dest = path.join(inbox, '_deleted', `sync-${stamp}`, p);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(full, dest);
    hashes.delete(p);
    if (m) {
      const dir = path.join(inbox, `item-${m[1]}`);
      const left = fs.readdirSync(dir).filter((f) => /^photo-\d+\.jpg$/i.test(f));
      if (!left.length) {
        const rest = path.join(inbox, '_deleted', `item-${m[1]}-${stamp}`);
        try { fs.renameSync(dir, rest); } catch {}
        console.log(`item-${m[1]} deleted on the phone (moved to inbox/_deleted)`);
      }
    }
  };

  const readBody = (req, cb) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => cb(Buffer.concat(chunks))); };
  const json = (res, code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };

  let lastPhoneAt = 0;
  let helloExtra = () => ({}); // e.g. this computer's app and package versions (updater.js)
  // Returns true when it handled the request.
  const handle = (req, res, url) => {
    if (!url.pathname.startsWith('/sync/')) return false;
    lastPhoneAt = Date.now();
    const p = url.searchParams.get('path');

    if (req.method === 'GET' && url.pathname === '/sync/hello') {
      json(res, 200, { ok: true, id: me.id, name: me.name, version: 1, ...helloExtra() });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/sync/manifest') {
      const m = manifest();
      if (req.headers['if-none-match'] === m.etag) { res.writeHead(304, { ETag: m.etag }); res.end(); return true; }
      json(res, 200, { ok: true, id: me.id, name: me.name, etag: m.etag, files: m.files }, { ETag: m.etag });
      return true;
    }
    if (!allowed(p)) { json(res, 400, { ok: false, error: 'path not synced' }); return true; }
    const full = path.join(inbox, p);

    if (req.method === 'GET' && url.pathname === '/sync/file') {
      fs.readFile(full, (err, buf) => {
        if (err) return json(res, 404, { ok: false });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-MD5': md5Of(buf) });
        res.end(buf);
      });
      return true;
    }
    if (req.method === 'PUT' && url.pathname === '/sync/file') {
      readBody(req, (buf) => {
        try {
          fs.mkdirSync(path.dirname(full), { recursive: true });
          const tmp = `${full}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, buf);
          const mt = Number(url.searchParams.get('mtime'));
          if (mt > 0) fs.utimesSync(tmp, new Date(), new Date(mt));
          fs.renameSync(tmp, full);
          hashes.delete(p);
          const md5 = md5Of(buf);
          json(res, 200, { ok: true, md5 });
          try { onFile(p, 'put'); } catch (e) { console.log(`after sync of ${p}: ${e.message}`); }
        } catch (e) { json(res, 500, { ok: false, error: e.message }); }
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/sync/delete') {
      try { trash(p); json(res, 200, { ok: true }); try { onFile(p, 'delete'); } catch {} }
      catch (e) { json(res, 409, { ok: false, error: e.code === 'EPERM' || e.code === 'EBUSY' ? 'a file in this item is open on the PC' : e.message }); }
      return true;
    }
    json(res, 404, { ok: false });
    return true;
  };

  return { handle, me, ITEM_FILE, phoneSeenAt: () => lastPhoneAt, setHelloExtra: (fn) => { helloExtra = fn; } };
};
