// The phone's own copy of every item: the master copy. Files live in the app's private folder in the same layout as
// a computer's inbox folder (item-NNN/photo-001.jpg, note.txt, draft.json, inventory.json, ...), so syncing with a
// computer is a straight file-for-file copy (see sync.js).
//
// index.json remembers each file's fingerprint (md5), what each computer had at the last sync (base), and which sold
// items' photos were shrunk to thumbnails to save space (pruned).
import * as FileSystem from 'expo-file-system/legacy';
import * as ImageManipulator from 'expo-image-manipulator';

const ROOT = `${FileSystem.documentDirectory}lister/`;
const INBOX = `${ROOT}inbox/`;
const THUMBS = `${ROOT}thumbs/`;
const TRASH = `${ROOT}trash/`;
const STATE_FILE = `${ROOT}state.json`;
const INDEX_FILE = `${ROOT}index.json`;

export const pad = (n) => String(n).padStart(3, '0');
export const itemDir = (n) => `item-${pad(n)}`;
const ITEM_PATH = /^item-(\d{3,})\/(.+)$/;
export const itemOf = (p) => { const m = ITEM_PATH.exec(p); return m ? Number(m[1]) : null; };

export const state = { nextItem: 1, computers: [], lastSeen: {}, synced: false };
export const index = { local: {}, base: {}, pruned: {} }; // local: path -> { md5, mtime, size }; base: pcId -> { path: md5 }
let version = 0; // bumps on every local change
const listeners = new Set();
const jsonCache = new Map(); // path -> { md5, data }

export const getVersion = () => version;
export const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
let emitTimer = null;
const changed = () => {
  version += 1;
  saveIndexSoon();
  if (!emitTimer) emitTimer = setTimeout(() => { emitTimer = null; for (const fn of listeners) fn(); }, 150);
};

const readText = async (uri) => { try { return await FileSystem.readAsStringAsync(uri); } catch { return null; } };
const ensureDir = async (uri) => { try { await FileSystem.makeDirectoryAsync(uri, { intermediates: true }); } catch {} };
const md5Of = async (uri) => (await FileSystem.getInfoAsync(uri, { md5: true })).md5;

export const uri = (p) => INBOX + p;

let ready = null;
export const init = () => {
  if (!ready) {
    ready = (async () => {
      await ensureDir(INBOX);
      await ensureDir(THUMBS);
      await ensureDir(TRASH);
      const s = await readText(STATE_FILE);
      if (s) { try { Object.assign(state, JSON.parse(s)); } catch {} }
      const i = await readText(INDEX_FILE);
      if (i) { try { Object.assign(index, JSON.parse(i)); } catch {} }
      await trimTrash();
    })();
  }
  return ready;
};

let stateTimer = null;
export const saveState = () => {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => FileSystem.writeAsStringAsync(STATE_FILE, JSON.stringify(state)).catch(() => {}), 200);
};
let indexTimer = null;
const saveIndexSoon = () => {
  clearTimeout(indexTimer);
  indexTimer = setTimeout(() => FileSystem.writeAsStringAsync(INDEX_FILE, JSON.stringify(index)).catch(() => {}), 1000);
};
export const saveIndex = saveIndexSoon;

// Records a file that is now on disk at uri(p).
const record = async (p, mtime = Date.now()) => {
  const info = await FileSystem.getInfoAsync(uri(p), { md5: true });
  if (!info.exists) { delete index.local[p]; return null; }
  index.local[p] = { md5: info.md5, mtime: Math.round(mtime), size: info.size };
  delete index.pruned[p];
  jsonCache.delete(p);
  changed();
  return info.md5;
};

export const readJson = async (p) => {
  const e = index.local[p];
  if (!e || index.pruned[p]) return null;
  const c = jsonCache.get(p);
  if (c && c.md5 === e.md5) return c.data;
  const t = await readText(uri(p));
  let data = null;
  try { data = t ? JSON.parse(t) : null; } catch {}
  jsonCache.set(p, { md5: e.md5, data });
  return data;
};

export const writeText = async (p, text) => {
  const m = /^(.*)\//.exec(p);
  if (m) await ensureDir(INBOX + m[1]);
  await FileSystem.writeAsStringAsync(uri(p), text);
  return record(p);
};
export const writeJson = (p, data) => writeText(p, JSON.stringify(data, null, 2));

// A file downloaded from a computer (already at tmpUri). Keeps the computer's modified time.
export const putDownloaded = async (p, tmpUri, mtime) => {
  const m = /^(.*)\//.exec(p);
  if (m) await ensureDir(INBOX + m[1]);
  await FileSystem.deleteAsync(uri(p), { idempotent: true });
  await FileSystem.moveAsync({ from: tmpUri, to: uri(p) });
  return record(p, mtime);
};

export const removeFile = async (p) => {
  await FileSystem.deleteAsync(uri(p), { idempotent: true });
  if (index.pruned[p]) await FileSystem.deleteAsync(thumbUri(p), { idempotent: true });
  delete index.local[p];
  delete index.pruned[p];
  jsonCache.delete(p);
  changed();
};

// Deleting an item: its folder goes to the phone's trash (emptied after 30 days); sync then deletes it on computers.
export const removeItem = async (n) => {
  const d = itemDir(n);
  await FileSystem.moveAsync({ from: INBOX + d, to: `${TRASH}${d}-${Date.now()}` }).catch(() => {});
  for (const p of Object.keys(index.local)) {
    if (p.startsWith(`${d}/`)) {
      if (index.pruned[p]) await FileSystem.deleteAsync(thumbUri(p), { idempotent: true });
      delete index.local[p];
      delete index.pruned[p];
      jsonCache.delete(p);
    }
  }
  changed();
};
const trimTrash = async () => {
  try {
    for (const f of await FileSystem.readDirectoryAsync(TRASH)) {
      const t = Number((/-(\d+)$/.exec(f) || [])[1]);
      if (t && Date.now() - t > 30 * 86400000) await FileSystem.deleteAsync(TRASH + f, { idempotent: true });
    }
  } catch {}
};

// A new item from the camera: photos (cache files, in shot order) and an optional note. Numbered by the phone.
export const newItem = async (photoUris, note) => {
  await init();
  const n = state.nextItem;
  state.nextItem = n + 1;
  saveState();
  const d = itemDir(n);
  await ensureDir(INBOX + d);
  for (let i = 0; i < photoUris.length; i++) {
    const p = `${d}/photo-${pad(i + 1)}.jpg`;
    await FileSystem.copyAsync({ from: photoUris[i], to: uri(p) });
    await record(p);
  }
  if (note) await writeText(`${d}/note.txt`, `${note}\n`);
  return n;
};

export const bumpCounter = (atLeast) => { if (atLeast > state.nextItem) { state.nextItem = atLeast; saveState(); } };

// Gives a phone-only item a new number (it collided with a different item already on a computer).
export const renumber = async (oldN, newN) => {
  const from = itemDir(oldN);
  const to = itemDir(newN);
  await FileSystem.moveAsync({ from: INBOX + from, to: INBOX + to });
  for (const p of Object.keys(index.local)) {
    if (!p.startsWith(`${from}/`)) continue;
    const q = `${to}/${p.slice(from.length + 1)}`;
    index.local[q] = index.local[p];
    delete index.local[p];
    jsonCache.delete(p);
  }
  bumpCounter(newN + 1);
  changed();
};

// ---- Sold items: keep small thumbnails on the phone, full photos stay on the computers ----
const thumbUri = (p) => `${THUMBS}${p.replace('/', '-')}`;
export const photoUri = (p) => (index.pruned[p] ? thumbUri(p) : uri(p));
export const prunePhoto = async (p) => {
  if (index.pruned[p] || !index.local[p]) return;
  const out = await ImageManipulator.manipulateAsync(uri(p), [{ resize: { width: 360 } }], { compress: 0.7, format: ImageManipulator.SaveFormat.JPEG });
  await FileSystem.deleteAsync(thumbUri(p), { idempotent: true });
  await FileSystem.moveAsync({ from: out.uri, to: thumbUri(p) });
  await FileSystem.deleteAsync(uri(p), { idempotent: true });
  index.pruned[p] = index.local[p].md5; // still counts as "have it" for sync, so computers keep theirs
  jsonCache.delete(p);
  changed();
};

// ---- Reading items for the screens ----
const PICK = { A: 0, B: 90, C: 180, D: 270 };
const degreesFor = (e) => {
  if (e && typeof e === 'object') {
    const l = String(e.pick || '').trim().toUpperCase().slice(0, 1);
    if (l in PICK) return PICK[l];
    return [90, 180, 270].includes(Number(e.rotate)) ? Number(e.rotate) : 0;
  }
  return [90, 180, 270].includes(Number(e)) ? Number(e) : 0;
};

export const itemNumbers = () => {
  const s = new Set();
  for (const p of Object.keys(index.local)) { const n = itemOf(p); if (n) s.add(n); }
  return [...s].sort((a, b) => a - b);
};

export const photoNames = (n) => Object.keys(index.local)
  .filter((p) => p.startsWith(`${itemDir(n)}/photo-`) && /\.jpg$/i.test(p)).map((p) => p.slice(itemDir(n).length + 1)).sort();

// Everything the screens need about one item. Photos come in the listing's order, each with the turn that makes it
// upright (automatic orientation plus any rotate taps), the same as the computer's final/ copies.
export const readItem = async (n) => {
  const d = itemDir(n);
  const names = photoNames(n);
  if (!names.length) return null;
  const [draft, meta, owner, orient] = await Promise.all([
    readJson(`${d}/draft.json`), readJson(`${d}/inventory.json`), readJson(`${d}/owner.json`), readJson(`${d}/orientation.json`),
  ]);
  const have = new Set(names);
  const order = (draft && Array.isArray(draft.photoOrder) ? draft.photoOrder.filter((f) => have.has(f)) : []).slice(0, 8);
  const shown = order.length ? order : names.slice(0, 8);
  const rot = (draft && draft.photoRotations) || {};
  const photos = shown.map((f) => ({
    name: f, uri: photoUri(`${d}/${f}`),
    degrees: ((orient ? degreesFor(orient[f]) : 0) + (Number(rot[f]) || 0)) % 360,
  }));
  return {
    item: n, draft, meta: meta || {}, owner, photos, photoCount: names.length,
    hasNote: !!index.local[`${d}/note.txt`], oriented: !!orient,
  };
};
