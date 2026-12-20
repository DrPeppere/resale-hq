// The computer app, carried on the phone. Two channels, newest wins:
// - GitHub: release/build.js publishes every build as a GitHub release; on app start this checks
//   releases/latest and downloads the newest zip (works anywhere, no computer needed).
// - Wi-Fi: when a computer on the network has a newer package, its /sync/hello says so and the phone
//   downloads it from that computer instead (faster, local).
// The phone keeps the newest one and saves it to Download/Resale HQ (a folder you pick once), which any
// computer can see when the phone is plugged in. Resale HQ on an older computer spots it and offers to update;
// a new computer can copy the zip from there to install.
import * as Legacy from 'expo-file-system/legacy';
import { Directory, File, FileMode } from 'expo-file-system';
import * as store from './store';

const DIR = `${Legacy.documentDirectory}lister/package/`;
const ZIP = `${DIR}resale-hq.zip`;
const FOLDER = 'Resale HQ';
const REPO = 'DrPeppere/resale-hq';
const GH_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const ghZip = (v) => `https://github.com/${REPO}/releases/download/v${v}/resale-hq.zip`;
const status = { state: '', note: '' };
const listeners = new Set();
export const onPkg = (fn) => { listeners.add(fn); fn(info()); return () => listeners.delete(fn); };
const emit = () => { const i = info(); for (const fn of listeners) fn(i); };
export const info = () => ({ ...status, version: (store.state.pkg || {}).version || null, saved: (store.state.pkg || {}).saved || null, folder: !!(store.state.pkg || {}).dir });

const newer = (a, b) => !!a && String(a).localeCompare(String(b || '0'), 'en', { numeric: true }) > 0;
let busy = false;

// Downloads a package zip to the phone's private store, then offers/saves it for USB.
const fetchZip = async (url, version, note) => {
  status.state = 'downloading'; status.note = note; emit();
  await Legacy.makeDirectoryAsync(DIR, { intermediates: true }).catch(() => {});
  const part = `${ZIP}.part`;
  await Legacy.deleteAsync(part, { idempotent: true });
  const r = await Legacy.downloadAsync(url, part);
  if (r.status !== 200) throw new Error(`said ${r.status}`);
  await Legacy.deleteAsync(ZIP, { idempotent: true });
  await Legacy.moveAsync({ from: part, to: ZIP });
  store.state.pkg = { ...(store.state.pkg || {}), version, at: Date.now() };
  store.saveState();
  status.state = ''; status.note = '';
  emit();
  if (store.state.pkg.dir) await save();
};

// Called by sync after it reaches a computer.
export const offer = async (address, version) => {
  const have = (store.state.pkg || {}).version;
  if (busy || !newer(version, have)) return;
  busy = true;
  try {
    await fetchZip(`${address}/sync/package`, version, `Getting Resale HQ ${version} for computers…`);
  } catch (e) {
    status.state = 'error'; status.note = `Could not get the computer app: ${e.message}`; emit();
  } finally { busy = false; }
};

// GitHub channel, called on app start: the newest release newer than what the phone carries (e.g. no computer
// on this Wi-Fi has one). Silent when GitHub can't be reached; the Wi-Fi offer above still wins when around.
export const offerRemote = async () => {
  const have = (store.state.pkg || {}).version;
  if (busy) return;
  busy = true;
  try {
    let r;
    try { r = await fetch(GH_LATEST, { headers: { Accept: 'application/vnd.github+json' } }); } catch { return; }
    if (!r.ok) return;
    const v = String((await r.json()).tag_name || '').replace(/^v/, '');
    if (!v || !newer(v, have)) return;
    await fetchZip(ghZip(v), v, `Getting Resale HQ ${v} from GitHub…`);
  } catch (e) {
    status.state = 'error'; status.note = `Could not get the computer app from GitHub: ${e.message}`; emit();
  } finally { busy = false; }
};

// Pick the folder once (choose Download); the phone keeps permission to write there.
export const chooseFolder = async () => {
  const dir = await Directory.pickDirectoryAsync('content://com.android.externalstorage.documents/document/primary%3ADownload');
  if (!dir) return false;
  store.state.pkg = { ...(store.state.pkg || {}), dir: dir.uri };
  store.saveState();
  emit();
  if ((store.state.pkg || {}).version) await save();
  return true;
};

const copyInto = async (folder, name, mime, src) => {
  for (const e of folder.list()) if (e.name === name) e.delete();
  const out = folder.createFile(name, mime);
  if (typeof src === 'string') { await out.write(src); return; }
  const from = src.open(FileMode.ReadOnly);
  const to = out.open(FileMode.WriteOnly);
  try {
    const CHUNK = 1 << 20;
    let left = src.size;
    while (left > 0) {
      const bytes = await from.readBytes(Math.min(CHUNK, left));
      if (!bytes.length) break;
      await to.writeBytes(bytes);
      left -= bytes.length;
      status.note = `Saving for USB… ${Math.round(((src.size - left) / src.size) * 100)}%`; emit();
    }
  } finally { from.close(); to.close(); }
};

// Writes Download/Resale HQ/{resale-hq.zip, HOW-TO-INSTALL.txt, version.json}. version.json goes last, so a
// computer only offers the update once the zip is complete.
export const save = async () => {
  const p = store.state.pkg || {};
  if (!p.dir || !p.version || busy && status.state === 'saving') return;
  status.state = 'saving'; status.note = 'Saving for USB…'; emit();
  try {
    // Android won't hand out Download itself, so the picked folder is normally Download/Resale HQ: use it as is.
    const root = new Directory(p.dir);
    let folder = root.name === FOLDER ? root : root.list().find((e) => e.name === FOLDER && e instanceof Directory);
    if (!folder) folder = root.createDirectory(FOLDER);
    for (const e of folder.list()) if (e.name === 'version.json') e.delete();
    await copyInto(folder, 'resale-hq.zip', 'application/zip', new File(ZIP));
    await copyInto(folder, 'HOW-TO-INSTALL.txt', 'text/plain', [
      `Resale HQ ${p.version} (computer app)`,
      '',
      'NEW COMPUTER: copy resale-hq.zip to the computer, unzip it, and read HOW-TO-INSTALL.txt inside.',
      'UPDATE A COMPUTER: open Resale HQ on it and plug this phone in (USB mode: File transfer).',
      'The dashboard shows "Update from your phone".',
      '',
    ].join('\r\n'));
    await copyInto(folder, 'version.json', 'application/json', JSON.stringify({ version: p.version }));
    store.state.pkg = { ...store.state.pkg, saved: p.version };
    store.saveState();
    status.state = ''; status.note = '';
  } catch (e) {
    status.state = 'error'; status.note = `Could not save to the phone folder: ${e.message}. Tap "Choose folder" and pick Download again.`;
  }
  emit();
};
