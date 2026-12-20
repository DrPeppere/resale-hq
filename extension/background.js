// Resale HQ: Flyp Sync. Every 30 seconds it asks the Resale HQ receiver on this PC whether a sync is wanted
// (you clicked Sync Flyp, or the auto-sync timer is due). If so it opens Flyp in a background tab, reads the
// item and order lists, sends them to the receiver, clicks Analytics > Export data for the sales report (the
// receiver picks that file up from Downloads), and closes the tab. It only reads Flyp; it never edits anything.

const DEFAULT_BASE = 'http://127.0.0.1:8790';
const FLYP = 'https://tools.joinflyp.com';
let busy = false;

const getBase = async () => ((await chrome.storage.local.get('base')).base || DEFAULT_BASE).replace(/\/+$/, '');
const setStatus = (s) => chrome.storage.local.set({ status: { ...s, at: Date.now() } });

const api = async (pathname, body) => {
  const r = await fetch(`${await getBase()}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  if (!r.ok) throw new Error(`receiver said ${r.status}`);
  return r.json();
};

const ensureAlarm = () => chrome.alarms.create('poll', { periodInMinutes: 0.5 });
chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); poll(); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); poll(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'poll') poll(); });
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg === 'syncNow') { sync('popup').then(reply, (e) => reply({ ok: false, note: e.message })); return true; }
  if (msg === 'poll') { poll().then(() => reply(true)); return true; }
  return false;
});

async function poll() {
  if (busy) return;
  try {
    const r = await api('/api/ext/poll', { version: chrome.runtime.getManifest().version });
    const st = (await chrome.storage.local.get('status')).status || {};
    await setStatus({ ...st, connected: true });
    if (r.sync) await sync(r.reason || 'app');
  } catch (e) {
    const st = (await chrome.storage.local.get('status')).status || {};
    await setStatus({ ...st, connected: false, error: `Can't reach the Resale HQ app (${e.message}). Is it running?` });
  }
}

const waitForLoad = (tabId) => new Promise((resolve) => {
  const done = () => { chrome.tabs.onUpdated.removeListener(on); clearTimeout(t); resolve(); };
  const on = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
  const t = setTimeout(done, 30000);
  chrome.tabs.onUpdated.addListener(on);
});

const go = async (tabId, pathname) => { await chrome.tabs.update(tabId, { url: FLYP + pathname }); await waitForLoad(tabId); };

const inPage = async (tabId, func, args = []) => {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  if (!res) throw new Error('could not run in the Flyp tab');
  return res.result;
};

async function sync(reason) {
  if (busy) return { ok: false, note: 'already syncing' };
  busy = true;
  let tab;
  await setStatus({ connected: true, syncing: true, note: 'reading Flyp…' });
  try {
    tab = await chrome.tabs.create({ url: `${FLYP}/my-items`, active: false });
    await waitForLoad(tab.id);
    const items = await inPage(tab.id, readList);
    if (items.error) throw new Error(items.error);
    await go(tab.id, '/orders');
    const orders = await inPage(tab.id, readList);
    if (orders.error) throw new Error(orders.error);
    const imported = await api('/api/flyp/import', { items: items.rows, orders: orders.rows, source: 'extension', reason });
    await go(tab.id, '/analytics');
    const report = await inPage(tab.id, exportReport);
    await new Promise((r) => setTimeout(r, 4000)); // let the download start before the tab closes
    const short = Object.entries(orders.counts || {}).filter(([, c]) => c.got < c.want).map(([k, c]) => `${k} ${c.got}/${c.want}`);
    const note = `${items.rows.length} items, ${orders.rows.length} orders${short.length ? ` (missed some: ${short.join(', ')})` : ''}`
      + `${report ? ', sales report exported' : ', no sales report'}`;
    await setStatus({ connected: true, ok: true, lastSync: Date.now(), note });
    return { ok: true, note, imported };
  } catch (e) {
    const note = e.message || String(e);
    await setStatus({ connected: true, ok: false, note: `sync failed: ${note}` });
    try { await api('/api/ext/status', { ok: false, note }); } catch {}
    return { ok: false, note };
  } finally {
    if (tab) { try { await chrome.tabs.remove(tab.id); } catch {} }
    busy = false;
  }
}

// ---- These two run inside the Flyp tab. They only read the page and click Flyp's own page/size/export buttons. ----

async function readList() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const onOrders = location.pathname.startsWith('/orders');
  // Wait for the list (or Flyp's "no data" box) to appear.
  for (let i = 0; i < 40; i++) {
    if (document.querySelector('.single-item-card, .ant-empty')) break;
    await sleep(500);
  }
  if (!/tools\.joinflyp\.com$/.test(location.hostname) || !document.querySelector('.single-item-card, .ant-empty')) {
    return { error: `Flyp ${onOrders ? 'orders' : 'items'} list didn't load (signed out of Flyp?)` };
  }
  // 100 per page, using Flyp's own page-size control.
  const setSize = async () => {
    const size = document.querySelector('.ant-pagination-options-size-changer .ant-select-selector');
    if (size && !/100 \/ page/.test(size.innerText)) {
      size.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      await sleep(700);
      const opt = document.querySelector('.ant-select-item-option[title="100 / page"]');
      if (opt) { opt.click(); await sleep(2500); }
    }
  };
  await setSize();
  // The item/order photo: Flyp's own copy (cloudfront) or the marketplace's (Depop, Vinted, Mercari...), never the
  // little marketplace logo.
  const photoOf = (c) => {
    const imgs = [...c.querySelectorAll('img')].filter((i) => /^https:/.test(i.src) && !/marketplace icon/.test(i.alt || ''));
    return imgs.find((i) => /cloudfront/.test(i.src)) || imgs[0] || null;
  };
  const grab = (tabStatus) => [...document.querySelectorAll('.single-item-card')].map((c) => {
    const lines = c.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
    const photo = photoOf(c);
    if (onOrders) {
      const title = lines.find((l) => l !== 'SOLD') || '';
      const soldOn = (lines.find((l) => /^Sold on:/.test(l)) || '').replace('Sold on:', '').trim();
      const price = (lines.find((l) => /^Sold price:/.test(l)) || '');
      const m = price.match(/\$([\d,.]+)/); const b = price.match(/Bundle total: \$([\d,.]+)/);
      const view = (lines.find((l) => /^View on /.test(l)) || '').replace('View on ', '');
      const status = tabStatus || lines.find((l) => /^(Pending Shipping|Shipped|Complete|Completed|Cancelled|Canceled)$/i.test(l)) || '';
      return { title, soldDate: soldOn, soldPrice: m ? m[1].replace(/,/g, '') : '', bundleTotal: b ? b[1].replace(/,/g, '') : null, marketplace: view, status, imageUrl: photo ? photo.src : '' };
    }
    return {
      title: lines[0] || '',
      created: lines.find((l) => /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(l)) || '',
      price: (lines.find((l) => /^\$[\d,.]+$/.test(l)) || '').replace(/[$,]/g, ''),
      status: /\bsold\b/i.test(c.innerText) ? 'sold' : 'listed',
      marketplaces: [...c.querySelectorAll('img[alt$="marketplace icon"]')].map((i) => i.alt.replace(' marketplace icon', '')),
      imageUrl: photo ? photo.src : '',
    };
  });
  let lastFirst = null;
  const readPages = async (tabStatus) => {
    const rows = [];
    for (let page = 0; page < 60; page++) {
      // Wait until the cards have changed from the previous page (or tab) before reading.
      for (let i = 0; i < 20; i++) {
        const first = document.querySelector('.single-item-card');
        const sig = first ? first.innerText.slice(0, 120) : '';
        if (sig !== lastFirst) { lastFirst = sig; break; }
        await sleep(300);
      }
      await sleep(800); // photos fill in
      rows.push(...grab(tabStatus));
      const next = document.querySelector('li[title="Next Page"]');
      if (!next || next.classList.contains('ant-pagination-disabled') || next.getAttribute('aria-disabled') === 'true') break;
      next.click();
      await sleep(700);
    }
    return rows;
  };
  if (!onOrders) return { rows: await readPages() };
  // Orders: Flyp's "All" tab only shows the newest few, so read each status tab (Pending Shipping, Shipped,
  // Complete, Cancelled) in turn. Each tab shows its count, e.g. "Complete (63)".
  const tabs = [...document.querySelectorAll('.ant-tabs-tab')]
    .map((t) => ({ t, m: t.innerText.trim().match(/^(Pending Shipping|Shipped|Complete|Cancelled)\s*\((\d+)\)$/i) }))
    .filter((x) => x.m);
  if (!tabs.length) return { rows: await readPages() };
  const rows = [];
  const counts = {};
  for (const { t, m } of tabs) {
    const want = Number(m[2]);
    counts[m[1]] = { want, got: 0 };
    if (!want) continue;
    t.click();
    await sleep(1500);
    await setSize();
    const got = await readPages(m[1]);
    counts[m[1]].got = got.length;
    rows.push(...got);
  }
  return { rows, counts };
}

async function exportReport() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 30; i++) {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Export data');
    if (btn) { btn.click(); return true; }
    await sleep(500);
  }
  return false;
}
