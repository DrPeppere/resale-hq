// Keeps the phone and every Resale HQ computer on the same Wi-Fi in step. Every few seconds it asks each saved
// computer for its file list and copies files whichever way they changed (three-way: phone now, computer now, and
// what both had at the last sync). The phone is the hub, so the desktop and laptop stay up to date through it.
//
// It also hands out the AI work: each new item gets owner.json naming the computer that drafts it (the first one
// the phone reaches). Work goes to the computer the phone is with: an approval (or crosslist) made while the item's
// computer is out of reach moves the item to a computer that is here (see AWAY_* below).
import * as FileSystem from 'expo-file-system/legacy';
import * as Network from 'expo-network';
import * as store from './store';
import * as pkg from './pkg';

const PASS_MS = 4000;
// When the item's computer is out of reach, its work moves to the computer the phone is talking to:
// - work that never reached that computer (approved, edited or crosslist asked for while away from it): after 2 minutes
//   out of reach, so whichever computer the phone is with does it (e.g. the laptop when the seller is out);
// - work that computer already has but hasn't finished: only after 60 minutes, because it may still be doing it (a
//   desktop left on at home keeps filling approved drafts; moving them sooner would make the same Depop draft twice).
//   The 60 minutes are for a computer that was switched off with work still to do.
const AWAY_UNDELIVERED_MS = 2 * 60 * 1000;
const AWAY_DELIVERED_MS = 60 * 60 * 1000;
const status = { computers: [], busy: false, lastError: '', moving: 0 };
const listeners = new Set();
export const onStatus = (fn) => { listeners.add(fn); fn(status); return () => listeners.delete(fn); };
const emit = () => { for (const fn of listeners) fn({ ...status, computers: status.computers.map((c) => ({ ...c })) }); };

const getJson = async (url, ms = 3000, headers = {}) => {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers });
    if (r.status === 304) return { notModified: true };
    if (!r.ok) throw new Error(`computer said ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
};

const live = {}; // per computer id: { etag, files, syncedVersion }
const view = (c) => {
  const s = status.computers.find((x) => x.address === c.address);
  if (s) return s;
  const n = { address: c.address, id: c.id || null, name: c.name || c.address, online: false, lastSync: c.lastSync || null };
  status.computers.push(n);
  return n;
};

// Work still to do on an item, so it's worth moving to another computer if its owner is away.
const needsWork = async (n) => {
  const d = store.itemDir(n);
  const draft = await store.readJson(`${d}/draft.json`);
  if (!draft) return true;
  if (['changes_requested', 'approved'].includes(draft.status)) return true;
  const flyp = ((await store.readJson(`${d}/inventory.json`)) || {}).flyp || {};
  return flyp.crosslist === 'requested' || flyp.delist === 'requested';
};

// True when computer pc has every file of item n exactly as the phone has it now (as of the last sync with it).
const delivered = (n, pc) => {
  const b = store.index.base[pc] || {};
  const pre = `${store.itemDir(n)}/`;
  return Object.keys(store.index.local).every((p) => !p.startsWith(pre) || b[p] === store.index.local[p].md5);
};

async function syncWith(c) {
  const v = view(c);
  let hello;
  try { hello = await getJson(`${c.address}/sync/hello`, 2500); }
  catch { v.online = false; return; }
  if (!hello || !hello.id) { v.online = false; return; }
  // The same computer at a new address replaces the old entry.
  const dup = store.state.computers.find((x) => x.id === hello.id && x.address !== c.address);
  if (dup) store.state.computers = store.state.computers.filter((x) => x !== dup);
  c.id = hello.id; c.name = hello.name;
  v.id = hello.id; v.name = hello.name; v.online = true;
  store.state.lastSeen[c.id] = Date.now();
  store.saveState();
  // A newer computer app on this computer: carry it (runs in the background, doesn't hold up the item sync).
  if (hello.packageVersion) pkg.offer(c.address, hello.packageVersion);

  // Hand out work first (it changes local files, which makes the compare below run): new phone items go to this
  // computer; an item whose computer is out of reach and still needs work moves here (AWAY_* above).
  const everSynced = (n) => Object.values(store.index.base).some((b) => Object.keys(b).some((p) => store.itemOf(p) === n));
  for (const n of store.itemNumbers()) {
    const op = `${store.itemDir(n)}/owner.json`;
    const owner = await store.readJson(op);
    if (!owner) {
      if (!everSynced(n)) await store.writeJson(op, { pc: c.id, name: c.name, at: new Date().toISOString(), by: 'phone' });
      continue;
    }
    if (owner.pc === c.id) continue;
    const seen = store.state.lastSeen[owner.pc] || 0;
    const away = Date.now() - seen;
    if (away > AWAY_UNDELIVERED_MS && await needsWork(n) && (away > AWAY_DELIVERED_MS || !delivered(n, owner.pc))) {
      await store.writeJson(op, { pc: c.id, name: c.name, at: new Date().toISOString(), by: 'phone', from: owner.name || owner.pc });
    }
  }

  const lv = live[c.id] || (live[c.id] = {});
  const localChanged = lv.syncedVersion !== store.getVersion();
  const m = await getJson(`${c.address}/sync/manifest`, 8000, !localChanged && lv.etag ? { 'If-None-Match': lv.etag } : {});
  if (m.notModified) { v.lastSync = Date.now(); c.lastSync = v.lastSync; return; }
  lv.etag = m.etag;
  const remote = m.files || {};
  const local = store.index.local;
  let base = store.index.base[c.id] || (store.index.base[c.id] = {});

  // Safety: if a computer suddenly lacks most of what it had (its folder was emptied), don't copy those "deletes" to
  // the phone; treat it as a fresh computer instead.
  const baseKeys = Object.keys(base);
  const gone = baseKeys.filter((p) => !remote[p]).length;
  if (baseKeys.length > 20 && gone > baseKeys.length * 0.5) {
    status.lastError = `${c.name} lost most of its files; re-copying everything to it`;
    base = store.index.base[c.id] = {};
  }

  // Item numbers: the phone numbers new items, always above anything any computer has.
  const remoteItems = new Set(Object.keys(remote).map(store.itemOf).filter(Boolean));
  const maxRemote = Math.max(0, ...remoteItems);
  store.bumpCounter(maxRemote + 1);
  // A phone-only item whose number a computer already uses for a different item gets the next free number.
  for (const n of store.itemNumbers()) {
    if (!remoteItems.has(n) || everSynced(n)) continue;
    const p1 = `${store.itemDir(n)}/photo-001.jpg`;
    if (remote[p1] && local[p1] && remote[p1][2] !== local[p1].md5) await store.renumber(n, store.state.nextItem);
  }

  // Three-way compare.
  const ups = []; const downs = []; const delRemote = []; const delLocal = [];
  for (const p of new Set([...Object.keys(local), ...Object.keys(remote), ...Object.keys(base)])) {
    const L = local[p] && local[p].md5;
    const R = remote[p] && remote[p][2];
    const B = base[p];
    if (L === R) { if (L) base[p] = L; else delete base[p]; continue; }
    const lc = L !== B;
    const rc = R !== B;
    if (lc && !rc) (L ? ups : delRemote).push(p);
    else if (rc && !lc) (R ? downs : delLocal).push(p);
    else if (!L) downs.push(p); // changed on one side, deleted on the other: keep the change
    else if (!R) ups.push(p);
    else ((remote[p][1] || 0) > (local[p].mtime || 0) ? downs : ups).push(p); // both edited: newest wins
  }
  // owner.json goes last, so the computer only starts on an item once all its photos are there. Downloads bring
  // photos first, so a half-finished sync never leaves the phone an item with a draft but no photos.
  downs.sort((a, b) => (/\/photo-/.test(b) ? 1 : 0) - (/\/photo-/.test(a) ? 1 : 0) || a.localeCompare(b));
  const upRank = (p) => (/\/photo-/.test(p) ? 0 : p.endsWith('/owner.json') ? 2 : 1);
  ups.sort((a, b) => upRank(a) - upRank(b) || a.localeCompare(b));
  const work = ups.filter((p) => !store.index.pruned[p]).length + downs.length + delRemote.length + delLocal.length;
  status.moving = work;
  if (work) emit();

  for (const p of ups) {
    if (store.index.pruned[p]) continue; // a sold item's full photo now lives only on the computers
    const e = local[p];
    if (!e) continue;
    const r = await FileSystem.uploadAsync(`${c.address}/sync/file?path=${encodeURIComponent(p)}&mtime=${e.mtime}`, store.uri(p), {
      httpMethod: 'PUT', uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT, headers: { 'Content-Type': 'application/octet-stream' },
    });
    if (r.status !== 200) throw new Error(`sending ${p}: computer said ${r.status}`);
    base[p] = JSON.parse(r.body).md5;
    status.moving -= 1; emit();
  }
  for (const p of downs) {
    const plannedLocal = local[p] && local[p].md5;
    if (store.index.pruned[p]) { // sold item: keep the thumbnail, just note the computer's newer copy
      local[p] = { ...local[p], md5: remote[p][2] }; store.index.pruned[p] = remote[p][2]; base[p] = remote[p][2];
      continue;
    }
    const tmp = `${FileSystem.cacheDirectory}sync-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const r = await FileSystem.downloadAsync(`${c.address}/sync/file?path=${encodeURIComponent(p)}`, tmp);
    if (r.status !== 200) { await FileSystem.deleteAsync(tmp, { idempotent: true }); throw new Error(`getting ${p}: computer said ${r.status}`); }
    if ((local[p] && local[p].md5) !== plannedLocal) { await FileSystem.deleteAsync(tmp, { idempotent: true }); continue; } // edited on the phone meanwhile
    base[p] = await store.putDownloaded(p, tmp, remote[p][1]);
    status.moving -= 1; emit();
  }
  for (const p of delRemote) {
    const r = await fetch(`${c.address}/sync/delete?path=${encodeURIComponent(p)}`, { method: 'POST' });
    if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.error || `deleting ${p}: computer said ${r.status}`); }
    delete base[p];
    status.moving -= 1; emit();
  }
  for (const p of delLocal) {
    await store.removeFile(p);
    delete base[p];
    status.moving -= 1; emit();
  }
  store.saveIndex();
  lv.syncedVersion = store.getVersion();
  if (work) lv.etag = null; // the computer's list changed because of us; fetch it fresh next time
  v.lastSync = Date.now(); c.lastSync = v.lastSync;
  store.state.synced = true;
  store.saveState();
}

// Sold items: once a computer has the full photos, keep only thumbnails on the phone.
async function pruneSold() {
  let pv = null;
  try { pv = await store.readJson('_phone-view.json'); } catch {}
  for (const n of store.itemNumbers()) {
    const d = store.itemDir(n);
    const meta = (await store.readJson(`${d}/inventory.json`)) || {};
    const sold = !!meta.soldDate || !!(pv && pv.items && pv.items[n] && pv.items[n].sold);
    if (!sold) continue;
    for (const f of store.photoNames(n)) {
      const p = `${d}/${f}`;
      if (store.index.pruned[p]) continue;
      const md5 = store.index.local[p] && store.index.local[p].md5;
      const safe = Object.values(store.index.base).some((b) => b[p] === md5);
      if (safe) await store.prunePhoto(p).catch(() => {});
    }
  }
}

let running = false;
let wake = null;
export const syncNow = () => { if (wake) wake(); };

export async function start() {
  if (running) return;
  running = true;
  await store.init();
  for (const c of store.state.computers) view(c);
  emit();
  let passes = 0;
  for (;;) {
    await passOnce();
    if (++passes % 15 === 0) await pruneSold().catch(() => {});
    await new Promise((r) => { wake = r; setTimeout(r, PASS_MS); });
    wake = null;
  }
}

// One round over every saved computer.
export async function passOnce() {
  status.busy = true;
  const errors = [];
  for (const c of [...store.state.computers]) {
    try { await syncWith(c); }
    catch (e) { errors.push(`${c.name || c.address}: ${e.message}`); }
    emit();
  }
  status.lastError = errors.join(' · ');
  status.busy = false; status.moving = 0;
  emit();
}
export { pruneSold };

// ---- Managing the computer list ----
const norm = (a) => {
  let s = String(a || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//.test(s)) s = `http://${s}`;
  if (!/:\d+$/.test(s.replace(/^https?:\/\//, ''))) s = `${s}:8790`;
  return s;
};
export const addComputer = async (address) => {
  const a = norm(address);
  if (!a) throw new Error('Type the address shown on the computer (Help tab)');
  const hello = await getJson(`${a}/sync/hello`, 4000).catch(() => null);
  if (!hello || !hello.id) throw new Error(`No Resale HQ at ${a}. Is the app open on that computer, on this Wi-Fi?`);
  await store.init();
  store.state.computers = store.state.computers.filter((c) => c.address !== a && c.id !== hello.id);
  store.state.computers.push({ address: a, id: hello.id, name: hello.name });
  store.saveState();
  status.computers = status.computers.filter((c) => c.address !== a && c.id !== hello.id);
  view(store.state.computers[store.state.computers.length - 1]);
  emit(); syncNow();
  return hello.name;
};
export const removeComputer = (address) => {
  store.state.computers = store.state.computers.filter((c) => c.address !== address);
  status.computers = status.computers.filter((c) => c.address !== address);
  store.saveState(); emit();
};
// Looks for Resale HQ on every address of this Wi-Fi (takes ~10 seconds).
export const findComputers = async () => {
  const ip = await Network.getIpAddressAsync().catch(() => '');
  const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip || '');
  if (!m) throw new Error('Connect the phone to Wi-Fi first');
  const found = [];
  const hosts = Array.from({ length: 254 }, (_, i) => `http://${m[1]}.${i + 1}:8790`);
  for (let i = 0; i < hosts.length; i += 32) {
    await Promise.all(hosts.slice(i, i + 32).map(async (a) => {
      const h = await getJson(`${a}/sync/hello`, 1500).catch(() => null);
      if (h && h.id) found.push({ address: a, name: h.name, id: h.id });
    }));
  }
  for (const f of found) await addComputer(f.address).catch(() => {});
  return found;
};
