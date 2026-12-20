// Receives photos from the phone, files them into inbox/item-NNN/, and serves drafts back for review.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const feed = require('./feed'); // first, so every console line also reaches the dashboard's live feed
// sharp keeps recently used photos open on Windows, which blocks deleting or moving an item folder. Turn that off.
try { require('sharp').cache(false); } catch {}

const PORT = Number(process.env.RESALE_PORT) || 8790; // RESALE_PORT / RESALE_INBOX: only for test copies
const INBOX = process.env.RESALE_INBOX || path.join(__dirname, '..', 'inbox');
fs.mkdirSync(INBOX, { recursive: true });

const pad = (n) => String(n).padStart(3, '0');
const itemDir = (n) => path.join(INBOX, `item-${pad(n)}`);
const draftFile = (n) => path.join(itemDir(n), 'draft.json');

const photoNames = (n) => {
  try { return fs.readdirSync(itemDir(n)).filter((f) => /^photo-\d+\.jpg$/i.test(f)).sort(); }
  catch { return []; }
};
const countPhotos = (n) => photoNames(n).length;

// Resume at the highest existing item so restarts don't overwrite photos.
let current = 1;
for (const d of fs.readdirSync(INBOX)) {
  const m = /^item-(\d+)$/.exec(d);
  if (m) current = Math.max(current, Number(m[1]));
}
// A restart starts a fresh item rather than mixing new photos into an old one.
if (countPhotos(current) > 0) current += 1;

// Phone sync (sync.js). The phone is the master copy; files it sends land here and trigger the right follow-up.
let afterSync = () => {};
const sync = require('./sync')({ inbox: INBOX, onFile: (p, kind) => afterSync(p, kind) });
const ownerFile = (n) => path.join(itemDir(n), 'owner.json');
const claimItem = (n) => fs.writeFileSync(ownerFile(n), JSON.stringify({ pc: sync.me.id, name: sync.me.name, at: new Date().toISOString() }, null, 2));
// One-time: items made before phone sync belong to this computer (the phone keeps that when it copies them).
{
  let s = {}; try { s = JSON.parse(fs.readFileSync(path.join(INBOX, '_settings.json'), 'utf8')); } catch {}
  if (!s.syncMigrated) {
    let claimed = 0;
    for (let n = 1; n < current; n++) if (countPhotos(n) && !fs.existsSync(ownerFile(n))) { claimItem(n); claimed++; }
    fs.writeFileSync(path.join(INBOX, '_settings.json'), JSON.stringify({ ...s, syncMigrated: true }, null, 2));
    if (claimed) console.log(`phone sync set up: ${claimed} existing items belong to this computer (${sync.me.name})`);
  }
}

const drafter = require('./drafter')({ inbox: INBOX, getCurrent: () => current, pcId: sync.me.id });
// Computer-app updates carried by the phone (updater.js).
const updater = require('./updater')({ isBusy: () => (drafter.state().active || []).length > 0 });
sync.setHelloExtra(() => ({ appVersion: updater.appVersion(), packageVersion: updater.packageVersion() }));

afterSync = (p, kind) => {
  if (p === '_flyp-sync.json' || p === '_sync.json') { try { writePricingReference(); } catch {} return; }
  const m = sync.ITEM_FILE.exec(p);
  if (!m) return;
  const n = Number(m[1]);
  if (kind === 'put') current = Math.max(current, n + 1);
  if (kind === 'put' && (m[2] === 'draft.json' || m[2].startsWith('photo-'))) drafter.afterDraftSync(n);
  drafter.schedule(m[2] === 'owner.json' ? drafter.BATCH_MS : drafter.REVISE_MS);
};
drafter.schedule(10000); // pick up anything left undrafted before a restart

// Photo URLs for the phone: the Gem's ordered, upright copies in final/ when they exist, else the originals.
const photoUrls = (n) => {
  let finals = [];
  try { finals = fs.readdirSync(path.join(itemDir(n), 'final')).filter((f) => /^photo-\d+\.jpg$/i.test(f)).sort(); }
  catch {}
  // ?v= changes when a photo is re-made (for example after a rotate) so the phone doesn't show a cached copy.
  if (finals.length) {
    return finals.map((f) => `/final/${n}/${f}?v=${Math.round(fs.statSync(path.join(itemDir(n), 'final', f)).mtimeMs)}`);
  }
  return photoNames(n).slice(0, 8).map((f) => `/photo/${n}/${f}`);
};

const readDraft = (n) => {
  try { return JSON.parse(fs.readFileSync(draftFile(n), 'utf8')); }
  catch { return null; }
};

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const readBody = (req, cb) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => cb(Buffer.concat(chunks)));
};

// ---- Inventory (computer dashboard) ----
// Per-item facts that are not part of the listing live in item-NNN/inventory.json.
const metaFile = (n) => path.join(itemDir(n), 'inventory.json');
const readMeta = (n) => { try { return JSON.parse(fs.readFileSync(metaFile(n), 'utf8')); } catch { return {}; } };
const META_FIELDS = ['itemType', 'gender', 'bin', 'cost', 'weightLbs', 'soldPrice', 'soldDate', 'soldOn', 'listedAt', 'notes'];

// Stock is bought by the pound: cost = weight x $/lb unless the seller typed a cost. Weight comes from the seller,
// then Claude's estimate in the draft, then a typical weight for the item type.
const TYPE_WEIGHT = {
  'T-shirts': 0.4, Shirts: 0.5, 'Sweaters & hoodies': 1.1, 'Jackets & coats': 1.8, 'Pants & jeans': 1.4, Shorts: 0.6,
  'Dresses & skirts': 0.7, Activewear: 0.5, Shoes: 2.5, 'Hats & accessories': 0.3, Bags: 1.2, Collectibles: 0.5, Other: 0.7,
};
const SETTINGS_FILE = path.join(INBOX, '_settings.json');
const costPerLb = () => {
  try { const v = Number(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).costPerLb); if (v > 0) return v; } catch {}
  return 2.35;
};
const costFor = (meta, draft, itemType) => {
  const weight = Number(meta.weightLbs) || Number(draft.weightLbs) || TYPE_WEIGHT[itemType] || 0.7;
  const weightFrom = meta.weightLbs ? 'you' : draft.weightLbs ? 'claude' : 'type';
  const typed = meta.cost !== undefined && meta.cost !== '';
  return {
    weightLbs: Math.round(weight * 100) / 100,
    weightFrom,
    cost: typed ? Number(meta.cost) : Math.round(weight * costPerLb() * 100) / 100,
    costEstimated: !typed,
  };
};

const TYPES = ['T-shirts', 'Shirts', 'Sweaters & hoodies', 'Jackets & coats', 'Pants & jeans', 'Shorts',
  'Dresses & skirts', 'Activewear', 'Shoes', 'Hats & accessories', 'Bags', 'Collectibles', 'Other'];
const GENDERS = ['Men', 'Women', 'Unisex', 'Kids'];

// Best guess from the listing text when neither the seller nor the Gem has set a type or gender.
const TYPE_WORDS = [
  ['Shoes', /\b(shoe|sneaker|boot|loafer|oxford|derby|chukka|sandal|heel|trainer)s?\b/i],
  ['Jackets & coats', /\b(jacket|coat|blazer|sport ?coat|parka|windbreaker|vest|fleece)\b/i],
  ['Sweaters & hoodies', /\b(sweater|hoodie|sweatshirt|cardigan|crewneck|pullover|knit)\b/i],
  ['T-shirts', /\b(t-?shirt|tee|tank)\b/i],
  ['Shirts', /\b(shirt|button[- ]?(up|down)|flannel|polo|blouse)\b/i],
  ['Pants & jeans', /\b(pants|jeans|trousers|chinos|cargos?|slacks|joggers)\b/i],
  ['Shorts', /\bshorts\b/i],
  ['Dresses & skirts', /\b(dress|skirt)\b/i],
  ['Hats & accessories', /\b(hat|cap|beanie|belt|scarf|tie|gloves|sunglasses|wallet)\b/i],
  ['Bags', /\b(bag|backpack|tote|purse)\b/i],
  ['Collectibles', /\b(poster|card|figure|toy|vinyl|record|pin|collectible)\b/i],
];
// The title names the item most reliably; the description can mention other garments ("knit" collar, "jacket" style).
const guessType = (title, more) => (TYPE_WORDS.find(([, re]) => re.test(title))
  || TYPE_WORDS.find(([, re]) => re.test(more)) || ['Other'])[0];
const guessGender = (text) => (/\bwomen'?s|\bladies\b|\bjuniors?\b/i.test(text) ? 'Women'
  : /\bkids?'?\b|\byouth\b|\btoddler\b/i.test(text) ? 'Kids'
    : /\bmen'?s\b/i.test(text) ? 'Men' : 'Unisex');

// Phone progress bar: 1 sent, 2 turning photos upright, 3 writing draft, 4 your review, 5 approved,
// 6 adding to Depop, 7 done.
const pipelineStage = (n, draft) => {
  const st = draft ? draft.status : null;
  let stage = 1;
  if (fs.existsSync(path.join(itemDir(n), 'orientation.json')) || fs.existsSync(path.join(itemDir(n), 'upright'))) stage = 3;
  else if (!draft) stage = 2;
  if (st === 'pending_review') stage = 4;
  else if (st === 'changes_requested') stage = 3;
  else if (st === 'approved') stage = 5;
  else if (st === 'filling') stage = 6;
  else if (st === 'in_depop') stage = 7;
  return stage;
};

const draftStatus = (n, draft) => (draft ? draft.status
  : fs.existsSync(path.join(itemDir(n), 'draft-error.txt')) ? 'failed' : 'waiting');

const inventoryItem = (n) => {
  const photos = photoNames(n);
  if (!photos.length) return null;
  const draft = readDraft(n) || {};
  const meta = readMeta(n);
  const text = `${draft.title || ''} ${draft.category || ''} ${draft.description || ''}`;
  const status = draftStatus(n, readDraft(n));
  // Where the item is in the seller's life cycle, newest fact wins.
  const stage = meta.soldDate ? 'sold' : meta.listedAt ? 'listed' : status === 'in_depop' ? 'in_depop'
    : ['approved', 'filling'].includes(status) ? 'approved' : status === 'pending_review' ? 'review'
      : ['failed', 'RESALE_failed'].includes(status) ? 'problem' : 'drafting';
  let note = '';
  try { note = fs.readFileSync(path.join(itemDir(n), 'note.txt'), 'utf8').trim(); } catch {}
  const itemType = meta.itemType || draft.itemType || guessType(draft.title || '', text);
  const costs = costFor(meta, draft, itemType);
  return {
    ...costs,
    check: draft.title ? priceCheck(draft, itemType, costs.cost) : null,
    item: n,
    photos: photos.length,
    photoUrls: photoUrls(n),
    thumb: photoUrls(n)[0],
    addedAt: new Date(fs.statSync(path.join(itemDir(n), photos[0])).mtimeMs).toISOString(),
    status,
    stage,
    pipeline: pipelineStage(n, readDraft(n)),
    title: draft.title || '',
    price: draft.price || '',
    brand: draft.brand || '',
    size: draft.size || '',
    condition: draft.condition || '',
    category: draft.category || '',
    phoneNote: note,
    itemType,
    gender: meta.gender || draft.gender || guessGender(text),
    typeGuessed: !(meta.itemType || draft.itemType),
    bin: meta.bin || '',
    soldPrice: meta.soldPrice ?? '',
    soldDate: meta.soldDate || '',
    soldOn: meta.soldOn || '',
    listedAt: meta.listedAt || '',
    notes: meta.notes || '',
    source: 'phone',
    flyp: meta.flyp || {},
  };
};

// Serves a photo; with ?w=400 (dashboard grid) a small copy is made once and kept in the folder's .thumbs/.
const sendImage = async (res, file, w) => {
  if (!fs.existsSync(file)) return json(res, 404, { ok: false });
  let out = file;
  const width = Number(w);
  if ([200, 400, 800].includes(width)) {
    const st = fs.statSync(file);
    const thumb = path.join(path.dirname(file), '.thumbs', `${path.basename(file, '.jpg')}-${width}-${Math.round(st.mtimeMs)}.jpg`);
    if (!fs.existsSync(thumb)) {
      try {
        fs.mkdirSync(path.dirname(thumb), { recursive: true });
        await require('sharp')(file).rotate().resize(width, width, { fit: 'inside' }).jpeg({ quality: 80 }).toFile(thumb);
      } catch { /* fall back to the full photo */ }
    }
    if (fs.existsSync(thumb)) out = thumb;
  }
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' });
  fs.createReadStream(out).pipe(res);
};

// ---- Flyp data merged into the inventory ----
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2);
// Depop titles in Flyp are the start of the description, so compare word overlap rather than exact text.
// Colours, genders, sizes and garment words appear in almost every title, so they don't count as evidence; a match
// needs at least three distinctive words (brand, print, model) in common.
const COMMON = new Set(('men mens women womens unisex kids size small medium large black white grey gray blue red green '
  + 'brown pink purple yellow orange navy cream tan beige olive shirt tee tshirt shirts tees hoodie sweatshirt sweater '
  + 'jacket coat pants jeans shorts dress skirt shoes boots graphic print vintage cotton sleeve short long button '
  + 'down front back with and the for tagged measurements request').split(' '));
const sameItem = (flypTitle, ourText) => {
  const a = [...new Set(words(flypTitle).slice(0, 14).filter((w) => !COMMON.has(w) && !/^\d+$/.test(w)))];
  if (a.length < 3) return false;
  const b = new Set(words(ourText));
  const hits = a.filter((w) => b.has(w)).length;
  // Titles lead with the brand ("Tommy Hilfiger ...", "Tommy Bahama ..."): its first two words must both appear.
  return a.slice(0, 2).every((w) => b.has(w)) && hits >= 3 && hits / a.length >= 0.7;
};
const flypOrderFor = (orders, title) => orders.find((o) => o.status !== 'cancelled' && (o.title === title || sameItem(o.title, title)));

// Marketplaces a synced row says the item is on: Flyp rows carry a marketplaces array; native marketplace
// sync rows carry one marketplace each (the same item appears once per marketplace).
const mpOf = (f) => (Array.isArray(f.marketplaces) && f.marketplaces.length ? f.marketplaces : [f.marketplace || ''].filter(Boolean));

// Synced marketplace items with no matching phone item become read-only inventory rows ("listed elsewhere").
const flypRows = (ours) => {
  const data = drafter.flypInfo().data;
  if (!data) return { rows: [], orders: [], syncedAt: null };
  const orders = Array.isArray(data.orders) ? data.orders : [];
  const ourTexts = ours.map((it) => `${it.title} ${(readDraft(it.item) || {}).description || ''}`);
  const rows = [];
  const mkOn = {}; // item -> Set of marketplaces seen across all its rows
  (data.items || []).forEach((f, i) => {
    const match = ours.findIndex((_, k) => sameItem(f.title, ourTexts[k]));
    if (match >= 0) {
      const it = ours[match];
      mkOn[it.item] = mkOn[it.item] || new Set();
      mpOf(f).forEach((m) => mkOn[it.item].add(m));
      it.flypListedOn = [...mkOn[it.item]];
      it.flypStatus = f.status;
      // Seen live on a marketplace, so the seller has published it even if they never pressed "listed".
      if (it.stage === 'in_depop' && f.status === 'listed') { it.stage = 'listed'; it.listedAt = it.listedAt || f.created || ''; }
      if (f.status === 'sold' && it.stage !== 'sold') {
        const order = flypOrderFor(orders, f.title);
        it.stage = 'sold';
        if (order) { it.soldPrice = it.soldPrice === '' ? order.soldPrice : it.soldPrice; it.soldDate = it.soldDate || order.soldDate; it.soldOn = it.soldOn || order.marketplace; }
      }
      return;
    }
    const order = flypOrderFor(orders, f.title);
    const sold = f.status === 'sold' || !!order;
    rows.push({
      item: `f${i}`, source: 'flyp', photos: 0,
      photoUrls: /^https:\/\//.test(f.imageUrl || '') ? [f.imageUrl] : [],
      thumb: /^https:\/\//.test(f.imageUrl || '') ? f.imageUrl : '',
      addedAt: f.created || '', status: f.status, stage: sold ? 'sold' : f.status === 'draft' ? 'drafting' : 'listed', pipeline: 7,
      title: f.title || '', price: f.price ?? '', brand: '', size: '', condition: '', category: '',
      itemType: guessType(f.title || '', ''), gender: guessGender(f.title || ''), typeGuessed: true,
      ...costFor({}, {}, guessType(f.title || '', '')),
      bin: '', soldPrice: order ? order.soldPrice : '', soldDate: order ? order.soldDate : '', soldOn: order ? order.marketplace : '',
      listedAt: f.created || '', notes: '', flypListedOn: mpOf(f), flyp: {},
    });
  });
  return { rows, orders, syncedAt: data.syncedAt || null };
};

// For "Crosslist everything I posted": item number -> marketplaces its synced rows showed at the last sync, so
// already-crosslisted items are skipped (and the Chrome run is told what it should find).
drafter.setKnownMarkets(() => {
  const ours = [];
  for (let n = 1; n < current; n++) { const it = inventoryItem(n); if (it) ours.push(it); }
  flypRows(ours);
  return Object.fromEntries(ours.filter((it) => (it.flypListedOn || []).length).map((it) => [it.item, it.flypListedOn]));
});

// Merges rows read off the marketplaces (or the extension) into inbox/_flyp-sync.json (name kept for compatibility).
// Everything is treated as untrusted text.
const importFlyp = (b) => {
  const file = path.join(INBOX, '_flyp-sync.json');
  let cur = {}; try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const clean = (s, n = 300) => String(s ?? '').slice(0, n);
  const toDate = (s) => { const d = new Date(s); return isNaN(d) ? clean(s, 20) : d.toISOString().slice(0, 10); };
  // Photos from Flyp's image host or the marketplaces' own (order photos come from Depop, Vinted, Mercari, eBay...).
  const img = (u) => (/^https:\/\/([a-z0-9.-]+\.cloudfront\.net|[a-z0-9.-]*\.vinted\.net|media-photos\.depop\.com|[a-z0-9.-]+\.mercdn\.net|i\.ebayimg\.com|[a-z0-9.-]+\.poshmark\.com)\//.test(u || '') ? clean(u, 400) : '');
  // Sold items drop out of Flyp's item list, so remember every photo ever seen (title -> image) for the ship list.
  cur.photos = cur.photos || {};
  for (const x of [...(cur.items || []), ...(Array.isArray(b.items) ? b.items : [])]) {
    if (x && x.title && img(x.imageUrl)) cur.photos[clean(x.title)] = img(x.imageUrl);
  }
  if (Array.isArray(b.items) && b.items.length) {
    cur.items = b.items.slice(0, 5000).map((x) => ({
      title: clean(x.title), created: toDate(x.created), price: Number(x.price) || 0,
      status: ['listed', 'sold', 'draft'].includes(x.status) ? x.status : 'listed',
      marketplaces: (Array.isArray(x.marketplaces) ? x.marketplaces : []).map((m) => clean(m, 20).toLowerCase()),
      imageUrl: img(x.imageUrl),
    }));
  }
  if (Array.isArray(b.orders) && b.orders.length) {
    // Merge, don't replace: a sync may only read the newest page of orders. Same title + sale date = same order,
    // and the newer status (shipped, complete...) wins.
    const incoming = b.orders.slice(0, 5000).map((o) => ({
      title: clean(o.title), soldDate: toDate(o.soldDate), soldPrice: Number(o.soldPrice) || 0,
      bundleTotal: o.bundleTotal ? Number(o.bundleTotal) : null, marketplace: clean(o.marketplace, 20).toLowerCase(),
      status: clean(o.status, 30).toLowerCase(), imageUrl: img(o.imageUrl),
    }));
    const key = (o) => `${o.title}|${o.soldDate}`;
    const merged = new Map((cur.orders || []).map((o) => [key(o), o]));
    for (const o of incoming) merged.set(key(o), { ...(merged.get(key(o)) || {}), ...o, imageUrl: o.imageUrl || (merged.get(key(o)) || {}).imageUrl || '' });
    cur.orders = [...merged.values()].sort((a, b) => String(b.soldDate).localeCompare(String(a.soldDate)));
  }
  cur.syncedAt = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(cur, null, 2));
  console.log(`Flyp import: ${cur.items?.length || 0} items, ${cur.orders?.length || 0} orders`);
  writePricingReference();
  return { items: cur.items?.length || 0, orders: cur.orders?.length || 0 };
};

// Rough brand key from a title or brand field: its first brand-like word ("Polo Ralph Lauren tee" -> "polo").
const BRAND_STOP = new Set(['vintage', 'men', 'mens', 'women', 'womens', 'the', 'a', 'black', 'white', 'grey', 'gray', 'blue',
  'red', 'pale', 'faded', 'navy', 'and', 'with', 'size', 'graphic', 'cotton', 'tee', 'shirt', 'new', 'nwt']);
const brandKey = (t) => (String(t || '').toLowerCase().replace(/[^a-z&' -]/g, ' ').split(/\s+/)
  .find((w) => w.length > 2 && !BRAND_STOP.has(w.replace(/'s$/, ''))) || 'other');

// ---- Phase 1 "brain": selling rules, price check, channel rules, sourcing scorecard, today list (no AI, no tokens) ----
const appSettings = () => {
  let s = {}; try { s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  return {
    minProfit: Number(s.minProfit) >= 0 && s.minProfit !== undefined ? Number(s.minProfit) : 3, // $ kept per item after fees and goods
    channelThreshold: Number(s.channelThreshold) > 0 ? Number(s.channelThreshold) : 15, // below this, skip high-fee marketplaces
    flypAutoHours: s.flypAutoHours !== undefined && Number(s.flypAutoHours) >= 0 ? Number(s.flypAutoHours) : 6, // extension auto-sync; 0 = off
    flypMarkets: { poshmark: true, vinted: true, ebay: true, mercari: false, ...(s.flypMarkets || {}) },
  };
};
// Seller fee per marketplace: [percent, flat]. Buyers pay shipping everywhere this seller sells.
const FEES = { depop: [0.08, 0], vinted: [0, 0], poshmark: [0.2, 0], ebay: [0.14, 0.4], mercari: [0.1, 0] };
const feeFor = (m, price) => (m === 'poshmark' && price < 15 ? 2.95 : (FEES[m] ? FEES[m][0] * price + FEES[m][1] : 0.1 * price));
const niceRound = (p) => { const steps = [5, 6, 7, 8, 10, 12, 14, 15, 18, 20, 22, 25, 28, 30, 35, 40, 45, 50, 60, 65, 75, 85, 100]; return steps.find((s) => s >= p) || Math.ceil(p / 10) * 10; };
const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

const flypData = () => {
  for (const f of ['_sync.json', '_flyp-sync.json']) {
    try { return JSON.parse(fs.readFileSync(path.join(INBOX, f), 'utf8')); } catch {}
  }
  return {};
};
const ownSales = (data = flypData()) => (Array.isArray(data.report) && data.report.length ? data.report : (data.orders || []).filter((o) => !/cancel/.test(o.status || '')))
  .map((s) => ({ title: s.title || '', price: Number(s.soldPrice) || 0, marketplace: s.marketplace || 'other', soldDate: s.soldDate || '',
    type: guessType(s.title || '', ''), brand: brandKey(s.title), fee: (Number(s.fee) || 0) + (Number(s.shipSeller) || 0) }))
  .filter((s) => s.price > 0);
const mercariCount = (data = flypData()) => (data.items || []).filter((i) => i.status === 'listed' && (i.marketplaces || []).includes('mercari')).length;

// Which marketplaces an item should go to: cheap items skip the 20%-fee marketplaces; Mercari only while slots remain.
const recommendedMarkets = (price) => {
  const s = appSettings();
  const p = Number(price) || 0;
  const out = ['vinted'];
  if (p >= s.channelThreshold) out.push('poshmark', 'ebay');
  if (mercariCount() < 100) out.push('mercari');
  // Mercari is decided by free slots; the others can be switched off with the Flyp bar checkboxes.
  return out.filter((m) => m === 'mercari' || s.flypMarkets[m] !== false);
};

// Compares a draft's price with what the seller's own similar items sold for, and the lowest price that still pays.
const priceCheck = (draft, itemType, cost) => {
  const s = appSettings();
  const sales = ownSales();
  const brand = brandKey(draft.brand || draft.title);
  const bySame = sales.filter((x) => x.brand === brand && brand !== 'other');
  const byType = sales.filter((x) => x.type === itemType);
  const basis = bySame.length >= 3 ? { label: `your ${bySame.length} ${brand} sales`, med: median(bySame.map((x) => x.price)) }
    : byType.length >= 3 ? { label: `your ${byType.length} ${itemType} sales`, med: median(byType.map((x) => x.price)) } : null;
  const price = Number(draft.price) || 0;
  const markets = ['depop', ...recommendedMarkets(price)];
  // Lowest price where every recommended marketplace still leaves cost + minimum profit after its fee.
  let floor = 5;
  while (floor < 500 && markets.some((m) => floor - feeFor(m, floor) < cost + s.minProfit)) floor += 0.5;
  const suggested = basis ? Math.max(niceRound(floor), niceRound(basis.med)) : null;
  let verdict = 'ok';
  if (price && price < floor) verdict = 'below floor';
  else if (price && suggested && price > suggested * 1.4) verdict = 'high';
  const note = [
    basis ? `${basis.label} sold for a median $${basis.med}` : 'not enough of your own sales of this kind yet',
    `floor $${floor} (goods $${cost} + fees + $${s.minProfit} profit)`,
    suggested ? `suggested $${suggested}` : '',
    verdict === 'high' ? 'this draft is well above what your similar items sell for' : verdict === 'below floor' ? 'below your floor: you would barely profit' : '',
  ].filter(Boolean).join(' · ');
  return { verdict, floor, suggested, basis: basis ? basis.label : '', basisMedian: basis ? basis.med : null, markets, note };
};

// What to buy: profit per pound and how fast each type and brand sells, from the seller's own sales.
const scorecard = () => {
  const data = flypData();
  const sales = ownSales(data);
  const listed = (data.items || []).filter((i) => i.status === 'listed');
  const rate = costPerLb();
  const rows = (key, list, listedOf) => {
    const g = {};
    for (const x of list) (g[key(x)] = g[key(x)] || []).push(x);
    return Object.entries(g).map(([k, v]) => {
      const w = v.reduce((a, x) => a + (TYPE_WEIGHT[x.type] || 0.7), 0) / v.length;
      const net = v.reduce((a, x) => a + x.price - (x.fee || feeFor(x.marketplace, x.price)), 0) / v.length;
      const still = listedOf(k);
      const sellThrough = v.length / (v.length + still);
      const perLb = (net - w * rate) / w;
      const verdict = v.length >= 3 && perLb >= 15 && sellThrough >= 0.25 ? 'Buy more'
        : perLb < 6 || sellThrough < 0.12 ? 'Skip unless special' : 'Good';
      return { key: k, sold: v.length, median: median(v.map((x) => x.price)), net: Math.round(net * 100) / 100,
        weight: Math.round(w * 100) / 100, profitPerLb: Math.round(perLb * 100) / 100, listed: still,
        sellThrough: Math.round(sellThrough * 100), verdict };
    }).sort((a, b) => b.profitPerLb * Math.min(b.sold, 5) - a.profitPerLb * Math.min(a.sold, 5));
  };
  return {
    costPerLb: rate,
    byType: rows((x) => x.type, sales, (k) => listed.filter((i) => guessType(i.title || '', '') === k).length),
    byBrand: rows((x) => x.brand, sales, (k) => listed.filter((i) => brandKey(i.title) === k).length).filter((r) => r.sold >= 2 && r.key !== 'other'),
  };
};

// inbox/_pricing-reference.md: a compact summary of the seller's own sales that the drafter reads before pricing, so
// prices follow what their items actually sell for. Rebuilt after every Flyp import and at startup.
const writePricingReference = () => {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(path.join(INBOX, '_flyp-sync.json'), 'utf8')); } catch { return; }
  const sales = (Array.isArray(data.report) && data.report.length ? data.report : (data.orders || []).filter((o) => !/cancel/.test(o.status || '')))
    .map((s) => ({ ...s, price: Number(s.soldPrice) || 0, type: guessType(s.title || '', '') })).filter((s) => s.price > 0);
  if (!sales.length) return;
  const listed = (data.items || []).filter((i) => i.status === 'listed');
  const q = (arr, p) => { const a = arr.slice().sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : 0; };
  const m = (n) => `$${(Math.round(n * 100) / 100).toString()}`;
  const stats = (arr) => `${arr.length} sold · median ${m(q(arr, 0.5))} · middle half ${m(q(arr, 0.25))}-${m(q(arr, 0.75))}`;
  const group = (key) => { const g = {}; for (const s of sales) { const k = key(s); (g[k] = g[k] || []).push(s.price); } return Object.entries(g).sort((a, b) => b[1].length - a[1].length); };
  const brandOf = brandKey;
  const lines = [
    '# Seller\'s own sales: pricing reference',
    `Auto-generated ${new Date().toISOString().slice(0, 10)} from Flyp (${sales.length} sales). Use it to keep prices at the level these buyers pay.`,
    '',
    `- **All sales:** ${stats(sales.map((s) => s.price))}`,
    `- **Current asking prices:** ${listed.length} active listings, median ask ${m(q(listed.map((i) => Number(i.price) || 0), 0.5))}. `
      + 'If asks run above the sold median, new prices should come down toward what sells.',
    '',
    '## By marketplace',
    ...group((s) => s.marketplace || 'other').map(([k, v]) => `- ${k}: ${stats(v)}`),
    '',
    '## By item type (guessed from titles)',
    ...group((s) => s.type).map(([k, v]) => {
      const ask = listed.filter((i) => guessType(i.title || '', '') === k).map((i) => Number(i.price) || 0);
      return `- ${k}: ${stats(v)}${ask.length ? ` · ${ask.length} still listed, median ask ${m(q(ask, 0.5))}` : ''}`;
    }),
    '',
    '## Brands with 2+ sales (first brand-like word of the title)',
    ...group((s) => brandOf(s.title)).filter(([, v]) => v.length >= 2).map(([k, v]) => `- ${k}: ${stats(v)}`),
    '',
    '## Most recent 40 sales (date | price | where | title)',
    ...sales.slice().sort((a, b) => String(b.soldDate).localeCompare(String(a.soldDate))).slice(0, 40)
      .map((s) => `- ${s.soldDate} | ${m(s.price)} | ${s.marketplace || '?'} | ${String(s.title).replace(/\s+/g, ' ').slice(0, 80)}`),
  ];
  fs.writeFileSync(path.join(INBOX, '_pricing-reference.md'), `${lines.join('\n')}\n`);
};

const importingReports = new Set();
const importSalesReport = async (full) => {
  if (importingReports.has(full)) return;
  importingReports.add(full);
  try {
    if (fs.statSync(full).size > 20 * 1024 * 1024) return;
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(full);
    const ws = wb.worksheets[0];
    // Find the header row by its "Title" / "Sold Price" cells rather than assuming a position.
    let head = 0;
    const cols = {};
    ws.eachRow((row, r) => {
      if (head) return;
      const vals = row.values.map((v) => String((v && v.text) || v || '').replace(/\s+/g, ' ').trim().toLowerCase());
      if (vals.includes('title') && vals.includes('sold price')) { head = r; vals.forEach((v, i) => { cols[v] = i; }); }
    });
    if (!head) throw new Error('no header row');
    const cell = (row, name) => { const v = row.values[cols[name]]; return v && typeof v === 'object' ? (v.text ?? v.result ?? '') : v; };
    const num = (v) => Number(String(v ?? '').replace(/[$,]/g, '')) || 0;
    const rows = [];
    ws.eachRow((row, r) => {
      if (r <= head) return;
      const title = String(cell(row, 'title') || '').trim();
      if (!title) return;
      const d = new Date(cell(row, 'sold date'));
      rows.push({
        title: title.slice(0, 300), marketplace: String(cell(row, 'sold on') || '').toLowerCase().slice(0, 20),
        soldDate: isNaN(d) ? '' : d.toISOString().slice(0, 10), soldPrice: num(cell(row, 'sold price')),
        cogs: num(cell(row, 'cost of goods')), fee: num(cell(row, 'marketplace fee')),
        shipSeller: num(cell(row, 'shipping paid by seller')), shipBuyer: num(cell(row, 'paid by buyer towards shipping')),
      });
    });
    const file = path.join(INBOX, '_flyp-sync.json');
    let cur = {}; try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    cur.report = rows;
    cur.reportAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(cur, null, 2));
    const done = path.join(INBOX, '_flyp-imports');
    fs.mkdirSync(done, { recursive: true });
    fs.renameSync(full, path.join(done, `${Date.now()}-${path.basename(full)}`));
    console.log(`Flyp sales report imported: ${rows.length} sales with fees and shipping`);
    writePricingReference();
  } finally { importingReports.delete(full); }
};

// The Flyp page can't send to this PC directly (Chrome blocks sites from reaching local addresses), so the reading
// script saves flyp-sync*.json to Downloads and this picks it up, imports it, and moves it out of the way.
const DOWNLOADS = path.join(os.homedir(), 'Downloads');
const checkDownloads = () => {
  let files = [];
  try { files = fs.readdirSync(DOWNLOADS).filter((f) => /^flyp-sync.*\.json$/i.test(f)); } catch { return; }
  // Flyp Analytics > Export data: a sales report with marketplace fees and shipping, one row per sale.
  let reports = [];
  try { reports = fs.readdirSync(DOWNLOADS).filter((f) => /^Flyp sales report.*\.xlsx$/i.test(f)); } catch {}
  for (const f of reports) importSalesReport(path.join(DOWNLOADS, f)).catch((e) => console.log(`could not import ${f}: ${e.message}`));
  for (const f of files) {
    const full = path.join(DOWNLOADS, f);
    try {
      if (fs.statSync(full).size > 20 * 1024 * 1024) continue;
      importFlyp(JSON.parse(fs.readFileSync(full, 'utf8')));
      const done = path.join(INBOX, '_flyp-imports');
      fs.mkdirSync(done, { recursive: true });
      fs.renameSync(full, path.join(done, `${Date.now()}-${f}`));
    } catch (e) { console.log(`could not import ${f}: ${e.message}`); }
  }
};
setInterval(checkDownloads, 3000);
try { writePricingReference(); } catch (e) { console.log(`pricing reference not written: ${e.message}`); }

const ext = { seenAt: 0 }; // last check-in from the Flyp Sync Chrome extension
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const lanAddresses = () => Object.values(os.networkInterfaces()).flat()
  .filter((a) => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')).map((a) => a.address);

const PUBLIC = path.join(__dirname, 'public');
const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/manifest.json': 'manifest.json', '/icon.svg': 'icon.svg' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const GEM_FILES = {
  baseline: path.join(__dirname, '..', 'gem', 'baseline.md'),
  playbook: path.join(__dirname, '..', 'gem', 'depop-playbook.md'),
  flyp: path.join(__dirname, '..', 'gem', 'flyp-playbook.md'),
  market: path.join(__dirname, '..', 'gem', 'market-guide.md'),
  mpCommon: path.join(__dirname, '..', 'gem', 'marketplaces', 'common.md'),
  mpEbay: path.join(__dirname, '..', 'gem', 'marketplaces', 'ebay.md'),
  mpPoshmark: path.join(__dirname, '..', 'gem', 'marketplaces', 'poshmark.md'),
  mpVinted: path.join(__dirname, '..', 'gem', 'marketplaces', 'vinted.md'),
  mpMercari: path.join(__dirname, '..', 'gem', 'marketplaces', 'mercari.md'),
  mpSync: path.join(__dirname, '..', 'gem', 'marketplaces', 'sync.md'),
};

// Fields the phone may edit on a draft, and the review states it may set.
const EDITABLE = ['title', 'description', 'price', 'condition', 'brand', 'size', 'category', 'hashtags', 'keywords', 'feedback'];
const PHONE_STATUSES = ['pending_review', 'approved', 'changes_requested'];

// The phone's item list: its own items with draft state, then everything else in Flyp.
const phoneItemsParts = () => {
    const items = [];
    for (let n = 1; n < current; n++) {
      const photos = photoNames(n);
      if (!photos.length) continue;
      const draft = readDraft(n);
      items.push({
        stage: pipelineStage(n, draft),
        stages: 7,
        item: n,
        photos: photos.length,
        thumb: photoUrls(n)[0],
        hasNote: fs.existsSync(path.join(itemDir(n), 'note.txt')),
        status: draftStatus(n, draft),
        crosslist: (readMeta(n).flyp || {}).crosslist || '',
        title: draft ? draft.title : null,
        source: 'phone',
        sold: !!readMeta(n).soldDate,
        listed: !!readMeta(n).listedAt,
        price: draft ? draft.price : '',
      });
    }
    // Everything else in Flyp (listed outside the phone app), so the phone shows the whole inventory.
    const ours = [];
    for (let n = 1; n < current; n++) { const it = inventoryItem(n); if (it) ours.push(it); }
    const merged = flypRows(ours);
    for (const p of items) {
      const o = ours.find((x) => x.item === p.item);
      if (o) { p.listed = p.listed || o.stage === 'listed'; p.sold = p.sold || o.stage === 'sold'; p.listedOn = o.flypListedOn || []; }
    }
    const flypItems = merged.rows.map((r) => ({
      item: r.item, source: 'flyp', title: r.title, thumb: r.thumb || null, photos: 0,
      status: r.stage === 'sold' ? 'flyp_sold' : r.stage === 'drafting' ? 'flyp_draft' : 'flyp_listed',
      price: r.price, listedOn: r.flypListedOn, added: r.addedAt,
      soldPrice: r.soldPrice, soldDate: r.soldDate, soldOn: r.soldOn,
    }));
    return { items, flypItems };
};
const phoneItems = () => { const p = phoneItemsParts(); return [...p.items, ...p.flypItems]; };

// inbox/_phone-view.json: what the phone can't work out from the item files alone (listed/sold from Flyp, price
// checks, the Flyp-only items). Synced to the phone; rewritten only when its content changes.
const PHONE_VIEW = path.join(INBOX, '_phone-view.json');
const writePhoneView = () => {
  let p;
  try { p = phoneItemsParts(); } catch (e) { return console.log(`phone view not built: ${e.message}`); }
  const items = {};
  for (const it of p.items) {
    const inv = inventoryItem(it.item);
    let owner = null; try { owner = JSON.parse(fs.readFileSync(ownerFile(it.item), 'utf8')).name || null; } catch {}
    items[it.item] = {
      listed: !!it.listed, sold: !!it.sold, listedOn: it.listedOn || [], owner,
      ...(inv && inv.check ? { priceCheck: inv.check.note, priceVerdict: inv.check.verdict, recommendedMarkets: inv.check.markets.filter((m) => m !== 'depop') } : {}),
    };
  }
  const text = JSON.stringify({ items, flyp: p.flypItems }, null, 1);
  let old = null; try { old = fs.readFileSync(PHONE_VIEW, 'utf8'); } catch {}
  if (old !== text) fs.writeFileSync(PHONE_VIEW, text);
};
setInterval(writePhoneView, 20000);
setTimeout(writePhoneView, 3000);

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  // The computer app package, for the phone to carry to other computers.
  if (req.method === 'GET' && url.pathname === '/sync/package') {
    const pv = updater.packageVersion();
    if (!pv) return json(res, 404, { ok: false });
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(updater.PACKAGE).size, 'X-Version': pv });
    return fs.createReadStream(updater.PACKAGE).pipe(res);
  }
  if (sync.handle(req, res, url)) return;

  if (url.pathname === '/api/update') return json(res, 200, { ok: true, ...updater.info() });
  if (req.method === 'POST' && url.pathname === '/api/update/usb') {
    if (!isLocal(req)) return json(res, 403, { ok: false, error: 'updates can only be started on this computer' });
    updater.updateFromUsb().then((ver) => json(res, 200, { ok: true, version: ver }), (e) => json(res, 409, { ok: false, error: e.message }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/update/remote') {
    if (!isLocal(req)) return json(res, 403, { ok: false, error: 'updates can only be started on this computer' });
    updater.updateFromRemote().then((ver) => json(res, 200, { ok: true, version: ver }), (e) => json(res, 409, { ok: false, error: e.message }));
    return;
  }

  // ---- Computer dashboard ----
  if (req.method === 'GET' && STATIC[url.pathname]) {
    const file = path.join(PUBLIC, STATIC[url.pathname]);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)], 'Cache-Control': 'no-cache' });
    return fs.createReadStream(file).pipe(res);
  }

  if (req.method === 'GET' && url.pathname === '/api/events') return feed.subscribe(req, res);

  if (req.method === 'GET' && url.pathname === '/api/info') {
    return json(res, 200, { ok: true, port: PORT, addresses: lanAddresses(), inbox: INBOX, currentItem: current, types: TYPES, genders: GENDERS });
  }

  if (req.method === 'GET' && url.pathname === '/api/inventory') {
    const items = [];
    for (let n = 1; n < current; n++) { const it = inventoryItem(n); if (it) items.push(it); }
    const flyp = flypRows(items);
    return json(res, 200, { ok: true, items: [...items, ...flyp.rows], orders: flyp.orders, flypSyncedAt: flyp.syncedAt, types: TYPES, genders: GENDERS });
  }

  // Custom commands for Claude and the model per step. Only this PC may queue commands or change models, because a
  // command can drive the signed-in Chrome.
  if (url.pathname === '/api/commands') {
    if (req.method === 'GET') return json(res, 200, { ok: true, commands: drafter.commands() });
    if (req.method === 'POST') {
      if (!isLocal(req)) return json(res, 403, { ok: false, error: 'commands can only be sent from the PC running the receiver' });
      return readBody(req, (body) => {
        let b; try { b = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
        if (typeof b.text !== 'string' || !b.text.trim()) return json(res, 400, { ok: false, error: 'type a command' });
        json(res, 200, { ok: true, command: drafter.addCommand(b.text.trim(), !!b.chrome) });
      });
    }
  }
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'commands' && parts[3] === 'cancel') {
    if (!isLocal(req)) return json(res, 403, { ok: false });
    drafter.cancelCommand(parts[2]);
    return json(res, 200, { ok: true });
  }
  // How many Claude runs may go at once (and how many of those in Chrome).
  if (req.method === 'POST' && url.pathname === '/api/limits') {
    if (!isLocal(req)) return json(res, 403, { ok: false, error: 'limits can only be changed on the PC running the receiver' });
    return readBody(req, (body) => {
      let b; try { b = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
      json(res, 200, { ok: true, limits: drafter.setLimits(b) });
    });
  }
  if (url.pathname === '/api/models') {
    if (req.method === 'GET') return json(res, 200, { ok: true, models: drafter.models(), defaults: drafter.modelDefaults });
    if (req.method === 'POST') {
      if (!isLocal(req)) return json(res, 403, { ok: false, error: 'models can only be changed on the PC running the receiver' });
      return readBody(req, (body) => {
        let b; try { b = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
        json(res, 200, { ok: true, models: drafter.setModels(b) });
      });
    }
  }

  // Sales analytics across every marketplace (Flyp orders), with costs from the weight estimate.
  if (req.method === 'GET' && (url.pathname === '/api/analytics' || url.pathname === '/api/analytics.csv')) {
    const days = Number(url.searchParams.get('days')) || 0;
    const since = days ? new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) : '';
    const data = drafter.flypInfo().data || {};
    const flypItems = Array.isArray(data.items) ? data.items : [];
    const ours = [];
    for (let n = 1; n < current; n++) { const it = inventoryItem(n); if (it) ours.push(it); }
    const sales = [];
    // Prefer Flyp's exported sales report (has fees and shipping); fall back to the orders read off the page.
    const useReport = Array.isArray(data.report) && data.report.length > 0;
    const source = useReport ? data.report : Array.isArray(data.orders) ? data.orders : [];
    for (const o of source) {
      if (/cancel/.test(o.status || '') || (since && o.soldDate < since)) continue;
      const mine = ours.find((it) => sameItem(o.title, `${it.title} ${(readDraft(it.item) || {}).description || ''}`));
      const listing = flypItems.find((f) => f.title === o.title) || flypItems.find((f) => sameItem(o.title, f.title));
      const itemType = mine ? mine.itemType : guessType(o.title, '');
      // Cost of goods typed in Flyp wins, then the phone item's cost, then the weight estimate.
      const cost = o.cogs > 0 ? o.cogs : mine ? mine.cost : costFor({}, {}, itemType).cost;
      // Report rows carry exact fees; marketplace orders don't, so estimate from the seller's fee table.
      const fees = (Number(o.fee) || 0) + (Number(o.shipSeller) || 0)
        || (useReport ? 0 : feeFor(o.marketplace, Number(o.soldPrice) || 0));
      const created = listing ? listing.created : mine ? mine.listedAt : '';
      const order = useReport ? (data.orders || []).find((x) => x.soldDate === o.soldDate && sameItem(x.title, o.title)) : o;
      sales.push({
        title: o.title, date: o.soldDate, marketplace: o.marketplace || 'other', price: Number(o.soldPrice) || 0,
        cost: cost + fees, goods: cost, fees,
        itemType, gender: mine ? mine.gender : guessGender(o.title), status: order ? order.status : '',
        daysToSell: created && o.soldDate ? Math.max(0, Math.round((new Date(o.soldDate) - new Date(created)) / 86400000)) : null,
      });
    }
    const cancelled = (data.orders || []).filter((o) => /cancel/.test(o.status) && (!since || o.soldDate >= since)).length;
    const group = (key) => {
      const g = {};
      for (const s of sales) {
        const k = s[key] || 'other';
        g[k] = g[k] || { key: k, sold: 0, revenue: 0, profit: 0 };
        g[k].sold += 1; g[k].revenue += s.price; g[k].profit += s.price - s.cost;
      }
      return Object.values(g).map((x) => ({ ...x, avg: x.revenue / x.sold })).sort((a, b) => b.revenue - a.revenue);
    };
    // Weekly buckets (Monday start) for the revenue/profit chart.
    const week = (d) => { const t = new Date(`${d}T12:00:00`); t.setDate(t.getDate() - ((t.getDay() + 6) % 7)); return t.toISOString().slice(0, 10); };
    const weeks = {};
    for (const s of sales) { if (!s.date) continue; const w = week(s.date); weeks[w] = weeks[w] || { week: w, revenue: 0, profit: 0, sold: 0 }; weeks[w].revenue += s.price; weeks[w].profit += s.price - s.cost; weeks[w].sold += 1; }
    const dts = sales.map((s) => s.daysToSell).filter((d) => d != null);
    const revenue = sales.reduce((a, s) => a + s.price, 0);
    const cost = sales.reduce((a, s) => a + s.cost, 0);
    const pending = (data.orders || []).filter((o) => /pending/.test(o.status) && (!since || o.soldDate >= since)).length;
    if (url.pathname.endsWith('.csv')) {
      const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const f2 = (n) => (Number(n) || 0).toFixed(2);
      const lines = [['Date', 'Item', 'Marketplace', 'Type', 'Gender', 'Sold price', 'Cost of goods', 'Fees + shipping', 'Profit', 'Days to sell', 'Status'].map(q).join(',')];
      for (const s of sales.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))) {
        lines.push([s.date, s.title, s.marketplace, s.itemType, s.gender, f2(s.price), f2(s.goods), f2(s.fees), f2(s.price - s.cost), s.daysToSell ?? '', s.status].map(q).join(','));
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="resale-hq-sales-${days ? `last-${days}-days` : 'all-time'}.csv"`,
      });
      return res.end(`﻿${lines.join('\r\n')}\r\n`);
    }
    return json(res, 200, {
      ok: true, days, syncedAt: data.syncedAt || null, reportAt: data.reportAt || null, usingReport: useReport, costPerLb: costPerLb(),
      totals: {
        revenue, cost, profit: revenue - cost,
        goods: sales.reduce((a, s) => a + s.goods, 0), fees: sales.reduce((a, s) => a + s.fees, 0), sold: sales.length, avg: sales.length ? revenue / sales.length : 0, cancelled,
        avgDaysToSell: dts.length ? Math.round(dts.reduce((a, b) => a + b, 0) / dts.length) : null,
        pendingShipping: pending,
        listings: flypItems.filter((f) => f.status === 'listed').length,
      },
      byMarketplace: group('marketplace'), byType: group('itemType'), byGender: group('gender'),
      weeks: Object.values(weeks).sort((a, b) => a.week.localeCompare(b.week)),
      recent: sales.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 25),
    });
  }

  // Selling rules: price paid per pound of stock, minimum profit per item, the price below which the high-fee
  // marketplaces (Poshmark, eBay) are skipped, how often marketplaces are re-synced, and the Poshmark share
  // bot interval. marketAutoHours/poshBotHours are the new names; flypAutoHours is kept as an alias.
  if (url.pathname === '/api/settings') {
    const view = () => ({ costPerLb: costPerLb(), minProfit: appSettings().minProfit, channelThreshold: appSettings().channelThreshold,
      flypAutoHours: appSettings().flypAutoHours, marketAutoHours: appSettings().flypAutoHours, poshBotHours: Number(appSettings().poshBotHours) || 0 });
    if (req.method === 'GET') return json(res, 200, { ok: true, ...view() });
    if (req.method === 'POST') {
      return readBody(req, (body) => {
        let b; try { b = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
        const patch = {};
        if ('costPerLb' in b) { const v = Number(b.costPerLb); if (!(v > 0 && v < 1000)) return json(res, 400, { ok: false, error: 'enter a price per pound' }); patch.costPerLb = v; }
        if ('minProfit' in b) { const v = Number(b.minProfit); if (!(v >= 0 && v < 1000)) return json(res, 400, { ok: false, error: 'enter a minimum profit' }); patch.minProfit = v; }
        if ('poshBotHours' in b) { const v = Number(b.poshBotHours); if (!(v >= 0 && v <= 168)) return json(res, 400, { ok: false, error: 'enter hours between 0 and 168' }); patch.poshBotHours = v; }
        const autoH = 'marketAutoHours' in b ? b.marketAutoHours : b.flypAutoHours;
        if (autoH !== undefined) { const v = Number(autoH); if (!(v >= 0 && v <= 168)) return json(res, 400, { ok: false, error: 'enter hours between 0 and 168' }); patch.flypAutoHours = v; }
        if ('channelThreshold' in b) { const v = Number(b.channelThreshold); if (!(v > 0 && v < 10000)) return json(res, 400, { ok: false, error: 'enter a price' }); patch.channelThreshold = v; }
        let s = {}; try { s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...s, ...patch }, null, 2));
        console.log(`selling rules updated: ${JSON.stringify(patch)}`);
        json(res, 200, { ok: true, ...view() });
      });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/scorecard') return json(res, 200, { ok: true, ...scorecard() });

  // Today: orders to ship, drafts to review, items ready to crosslist, and anything stuck.
  if (req.method === 'GET' && url.pathname === '/api/today') {
    const data = flypData();
    const ours = [];
    for (let n = 1; n < current; n++) { const it = inventoryItem(n); if (it) ours.push(it); }
    const days = (d) => (d ? Math.max(0, Math.round((Date.now() - new Date(`${d}T12:00:00`)) / 86400000)) : null);
    const ship = (data.orders || []).filter((o) => /pending/.test(o.status || '')).map((o) => {
      // Pictures only, so a looser match is fine: same opening words (Depop titles are the start of the description).
      const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const head = norm(o.title).slice(0, 24);
      const known = Object.entries(data.photos || {}).map(([title, imageUrl]) => ({ title, imageUrl }))
        .concat((data.items || []).filter((f) => f.imageUrl));
      const listing = known.find((f) => f.title === o.title) || known.find((f) => sameItem(o.title, f.title))
        || (head.length >= 12 && known.find((f) => norm(f.title).startsWith(head) || head.startsWith(norm(f.title).slice(0, 24))));
      const mine = ours.find((it) => sameItem(o.title, `${it.title} ${(readDraft(it.item) || {}).description || ''}`));
      const age = days(o.soldDate);
      return { title: o.title, soldDate: o.soldDate, daysSince: age, marketplace: o.marketplace, price: o.soldPrice,
        imageUrl: (listing && listing.imageUrl) || (mine && mine.thumb) || '', bin: mine ? mine.bin : '',
        urgent: age != null && age >= 2 };
    }).sort((a, b) => (b.daysSince ?? 0) - (a.daysSince ?? 0));
    return json(res, 200, {
      ok: true, flypSyncedAt: data.syncedAt || null, ship,
      review: ours.filter((it) => it.status === 'pending_review').map((it) => ({ item: it.item, title: it.title, thumb: it.thumb, price: it.price, check: it.check })),
      crosslist: ours.filter((it) => it.status === 'in_depop' && !(it.flyp || {}).crosslist && !(it.flypListedOn || []).length)
        .map((it) => ({ item: it.item, title: it.title, thumb: it.thumb, price: it.price, markets: recommendedMarkets(it.price) })),
      postedCandidates: drafter.postedCandidates().length,
      postedRunning: ours.filter((it) => (it.flyp || {}).batch && ['requested', 'running'].includes((it.flyp || {}).crosslist)).length,
      stuck: ours.filter((it) => ['failed', 'RESALE_failed'].includes(it.status) || (it.flyp || {}).crosslist === 'failed')
        .map((it) => ({ item: it.item, title: it.title, status: it.status, note: (it.flyp || {}).note || '' })),
      mercariSlots: Math.max(0, 100 - mercariCount(data)),
    });
  }

  // Flyp page -> receiver import. The sync step runs a fixed reading script on tools.joinflyp.com that posts the rows
  // here, which is far cheaper than having Claude read 270 rows. Only the Flyp site (or this PC) may call it.
  // ---- Flyp Sync Chrome extension (extension/ folder). It checks in every 30s from this PC's Chrome, and when a
  // sync is wanted it reads Flyp itself and posts to /api/flyp/import: no Claude run, no tokens. ----
  const fromExtension = isLocal(req) && /^chrome-extension:\/\//.test(req.headers.origin || '');
  if (req.method === 'POST' && url.pathname === '/api/ext/poll') {
    if (!fromExtension && !isLocal(req)) return json(res, 403, { ok: false });
    ext.seenAt = Date.now();
    const s = drafter.settings();
    if (!s.extInstalled) { drafter.saveSettings({ extInstalled: true }); console.log('Flyp Sync extension connected: syncs no longer use Claude'); }
    let sync = false; let reason = '';
    // A sync the extension started but never finished (Chrome closed mid-sync) is released after 10 minutes.
    if (s.flypSync === 'running' && s.flypSyncBy === 'extension' && Date.now() - (s.flypSyncStarted || 0) > 10 * 60 * 1000) {
      drafter.saveSettings({ flypSync: 'failed', flypSyncNote: 'the extension did not finish (was Chrome closed?)' });
    }
    const autoH = appSettings().flypAutoHours;
    const last = Date.parse(flypData().syncedAt || 0) || 0;
    if (s.flypSync === 'requested') { sync = true; reason = 'app'; }
    else if (autoH > 0 && s.flypSync !== 'running' && Date.now() - last > autoH * 3600 * 1000
      && Date.now() - (s.flypSyncStarted || 0) > 30 * 60 * 1000) { sync = true; reason = 'auto'; }
    if (sync) {
      drafter.saveSettings({ flypSync: 'running', flypSyncBy: 'extension', flypSyncStarted: Date.now(), flypSyncNote: '' });
      console.log(`Flyp sync started by the Chrome extension (${reason === 'auto' ? `auto, every ${autoH}h` : 'you asked'})`);
    }
    return json(res, 200, { ok: true, sync, reason });
  }
  if (req.method === 'POST' && url.pathname === '/api/ext/status') {
    if (!fromExtension && !isLocal(req)) return json(res, 403, { ok: false });
    return readBody(req, (body) => {
      let b = {}; try { b = JSON.parse(body.toString('utf8')); } catch {}
      if (!b.ok) {
        const note = String(b.note || 'unknown problem').slice(0, 200);
        drafter.saveSettings({ flypSync: 'failed', flypSyncNote: note });
        console.log(`Flyp sync (extension) failed: ${note}`);
      }
      json(res, 200, { ok: true });
    });
  }

  if (url.pathname === '/api/flyp/import') {
    const origin = req.headers.origin || '';
    const allowed = origin === 'https://tools.joinflyp.com' || (!origin && isLocal(req)) || fromExtension;
    if (origin === 'https://tools.joinflyp.com') {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    if (req.method === 'OPTIONS') { res.writeHead(allowed ? 204 : 403); return res.end(); }
    if (req.method === 'POST') {
      if (!allowed) return json(res, 403, { ok: false });
      return readBody(req, (body) => {
        let b; try { b = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
        const result = importFlyp(b);
        if (b.source === 'extension') {
          drafter.saveSettings({ flypSync: 'done', flypSyncNote: '' });
          console.log(`Flyp sync done by the extension: ${(b.items || []).length} items, ${(b.orders || []).length} orders read (no AI used)`);
        }
        json(res, 200, { ok: true, ...result });
      });
    }
  }

  // ---- Marketplace controls (paths keep the /api/flyp names; the phone and dashboard use them) ----
  if (req.method === 'GET' && url.pathname === '/api/flyp') {
    return json(res, 200, { ok: true, ...drafter.flypInfo(), data: undefined,
      ext: { installed: !!drafter.settings().extInstalled, online: Date.now() - ext.seenAt < 90 * 1000, seenAt: ext.seenAt || null },
      autoHours: appSettings().flypAutoHours });
  }

  if (req.method === 'POST' && url.pathname === '/api/flyp/posh') {
    drafter.requestPoshBot();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/flyp/markets') {
    return readBody(req, (body) => {
      let b; try { b = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
      drafter.setFlypMarkets(b);
      json(res, 200, { ok: true, markets: drafter.flypInfo().markets });
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/flyp/sync') { drafter.requestSync(); return json(res, 200, { ok: true }); }

  // "Crosslist everything I posted" (dashboard): marks every item in Depop drafts; one Flyp run sorts out which are
  // posted, Bulk Crosslists them to eBay + Poshmark, then each gets a Vinted run. Items another computer owns are
  // done by that computer once the phone carries the marks over.
  if (req.method === 'POST' && url.pathname === '/api/flyp/crosslist-posted') {
    const items = drafter.requestPostedBatch();
    return json(res, 200, { ok: true, items });
  }

  // "I published it on Depop → Crosslist": from the phone (/crosslist/N) or the dashboard (/api/flyp/crosslist/N).
  const crossN = parts[0] === 'crosslist' ? parts[1] : (parts[0] === 'api' && parts[1] === 'flyp' && parts[2] === 'crosslist' ? parts[3] : null);
  if (req.method === 'POST' && /^\d+$/.test(crossN || '')) {
    const n = Number(crossN);
    return readBody(req, (body) => {
      const draft = readDraft(n);
      if (!draft || draft.status !== 'in_depop') return json(res, 409, { ok: false, error: 'only items already in Depop can be crosslisted' });
      const st = (readMeta(n).flyp || {}).crosslist;
      if (st === 'requested' || st === 'running') return json(res, 409, { ok: false, error: 'already crosslisting' });
      let b = {}; try { b = JSON.parse(body.toString('utf8') || '{}'); } catch {}
      const meta = readMeta(n);
      if (!meta.listedAt) { meta.listedAt = new Date().toISOString().slice(0, 10); fs.writeFileSync(metaFile(n), JSON.stringify(meta, null, 2)); }
      // The phone sends no list: use the channel rules for this item's price.
      drafter.requestCrosslist(n, Array.isArray(b.markets) && b.markets.length ? b.markets : recommendedMarkets(draft.price));
      json(res, 200, { ok: true });
    });
  }

  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'flyp' && parts[2] === 'delist' && /^\d+$/.test(parts[3] || '')) {
    drafter.requestDelist(Number(parts[3]));
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'inventory' && /^\d+$/.test(parts[2] || '')) {
    const n = Number(parts[2]);
    return readBody(req, (body) => {
      if (!fs.existsSync(itemDir(n))) return json(res, 404, { ok: false });
      let edits;
      try { edits = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
      const meta = readMeta(n);
      for (const k of META_FIELDS) if (k in edits) { if (edits[k] === '' || edits[k] === null) delete meta[k]; else meta[k] = edits[k]; }
      fs.writeFileSync(metaFile(n), JSON.stringify(meta, null, 2));
      json(res, 200, { ok: true, item: inventoryItem(n) });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, { ok: true, ...drafter.state() });

  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'retry' && /^\d+$/.test(parts[2] || '')) {
    drafter.retry(Number(parts[2]));
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/pause') {
    return readBody(req, (body) => {
      let b = {};
      try { b = JSON.parse(body.toString('utf8')); } catch {}
      drafter.setPaused(!!b.paused);
      json(res, 200, { ok: true, paused: !!b.paused });
    });
  }

  // The Gem's instructions and the Depop playbook. Anyone on the Wi-Fi can read them; only this PC can change them,
  // because they steer what Claude does.
  if (parts[0] === 'api' && parts[1] === 'gem' && GEM_FILES[parts[2]]) {
    const file = GEM_FILES[parts[2]];
    if (req.method === 'GET') return json(res, 200, { ok: true, text: fs.readFileSync(file, 'utf8') });
    if (req.method === 'POST') {
      if (!isLocal(req)) return json(res, 403, { ok: false, error: 'instructions can only be edited on the PC running the receiver' });
      return readBody(req, (body) => {
        let b;
        try { b = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
        if (typeof b.text !== 'string' || !b.text.trim()) return json(res, 400, { ok: false, error: 'empty' });
        fs.copyFileSync(file, `${file}.bak`);
        fs.writeFileSync(file, b.text);
        console.log(`${path.basename(file)} updated from the dashboard (previous copy saved as .bak)`);
        json(res, 200, { ok: true });
      });
    }
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    return json(res, 200, { ok: true, currentItem: current, photos: countPhotos(current), id: sync.me.id, name: sync.me.name });
  }

  // Finished items (everything before the one being shot) with their draft state.
  if (req.method === 'GET' && url.pathname === '/items') return json(res, 200, { ok: true, items: phoneItems() });

  if (req.method === 'GET' && parts[0] === 'draft' && /^\d+$/.test(parts[1] || '')) {
    const draft = readDraft(Number(parts[1]));
    if (!draft) return json(res, 404, { ok: false, error: 'no draft yet' });
    draft.photoUrls = photoUrls(Number(parts[1]));
    const flyp = readMeta(Number(parts[1])).flyp || {};
    draft.crosslist = flyp.crosslist || '';
    draft.crosslistNote = flyp.note || '';
    draft.listedOn = flyp.listedOn || [];
    const inv = inventoryItem(Number(parts[1]));
    if (inv && inv.check) {
      draft.priceCheck = inv.check.note;
      draft.priceVerdict = inv.check.verdict;
      draft.recommendedMarkets = inv.check.markets.filter((m) => m !== 'depop');
    }
    return json(res, 200, { ok: true, draft });
  }

  // Phone saves edits and/or sets the review state.
  if (req.method === 'POST' && parts[0] === 'draft' && /^\d+$/.test(parts[1] || '')) {
    const n = Number(parts[1]);
    return readBody(req, (body) => {
      const draft = readDraft(n);
      if (!draft) return json(res, 404, { ok: false, error: 'no draft yet' });
      if (draft.status === 'filling' || draft.status === 'in_depop') {
        return json(res, 409, { ok: false, error: 'already being added to Depop' });
      }
      let edits;
      try { edits = JSON.parse(body.toString('utf8')); }
      catch { return json(res, 400, { ok: false, error: 'bad json' }); }
      for (const k of EDITABLE) if (typeof edits[k] === 'string') draft[k] = edits[k];
      if (PHONE_STATUSES.includes(edits.status)) draft.status = edits.status;
      draft.updatedAt = new Date().toISOString();
      fs.writeFileSync(draftFile(n), JSON.stringify(draft, null, 2));
      console.log(`draft item-${pad(n)} -> ${draft.status}`);
      if (draft.status === 'changes_requested' || draft.status === 'approved') drafter.schedule(drafter.REVISE_MS);
      json(res, 200, { ok: true, draft });
    });
  }

  // Phone's delete: move the item folder to inbox/_deleted so it can still be recovered from the PC.
  if (req.method === 'DELETE' && parts[0] === 'draft' && /^\d+$/.test(parts[1] || '')) {
    const n = Number(parts[1]);
    if (n >= current) return json(res, 400, { ok: false, error: 'item still being shot' });
    const draft = readDraft(n);
    if (draft && draft.status === 'filling') return json(res, 409, { ok: false, error: 'being added to Depop right now' });
    if (!fs.existsSync(itemDir(n))) return json(res, 404, { ok: false });
    const trash = path.join(INBOX, '_deleted');
    fs.mkdirSync(trash, { recursive: true });
    try { fs.renameSync(itemDir(n), path.join(trash, `item-${pad(n)}-${Date.now()}`)); }
    catch (e) {
      // Windows refuses while a file in the folder is open (a photo viewer, Explorer preview, a running Claude step).
      console.log(`item-${pad(n)} delete failed: ${e.code}`);
      return json(res, 409, { ok: false, error: 'a file in this item is open on the PC; close it and try again' });
    }
    console.log(`item-${pad(n)} deleted (moved to inbox/_deleted)`);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && parts[0] === 'photo' &&/^\d+$/.test(parts[1] || '') && /^photo-\d+\.jpg$/i.test(parts[2] || '')) {
    return sendImage(res, path.join(itemDir(Number(parts[1])), parts[2]), url.searchParams.get('w'));
  }

  // Phone's rotate button: turn one photo 90 degrees clockwise (index is its 1-based position in the final set).
  if (req.method === 'POST' && parts[0] === 'rotate' && /^\d+$/.test(parts[1] || '')) {
    const n = Number(parts[1]);
    return readBody(req, async (body) => {
      const draft = readDraft(n);
      if (!draft) return json(res, 404, { ok: false, error: 'no draft yet' });
      if (draft.status === 'filling' || draft.status === 'in_depop') {
        return json(res, 409, { ok: false, error: 'already being added to Depop' });
      }
      let req2;
      try { req2 = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
      const have = new Set(photoNames(n));
      const order = (draft.photoOrder || []).filter((f) => have.has(f)).slice(0, 8);
      const src = order[Number(req2.index) - 1];
      const deg = Number(req2.degrees);
      if (!src || ![90, 180, 270].includes(deg)) return json(res, 400, { ok: false, error: 'bad index or degrees' });
      draft.photoRotations = draft.photoRotations || {};
      const next = ((Number(draft.photoRotations[src]) || 0) + deg) % 360;
      if (next) draft.photoRotations[src] = next; else delete draft.photoRotations[src];
      draft.updatedAt = new Date().toISOString();
      fs.writeFileSync(draftFile(n), JSON.stringify(draft, null, 2));
      try { await drafter.finalize(n); } catch (e) { return json(res, 500, { ok: false, error: e.message }); }
      console.log(`item-${pad(n)} ${src} rotated to ${next} degrees`);
      json(res, 200, { ok: true, photoUrls: photoUrls(n) });
    });
  }

  if (req.method === 'GET' && parts[0] === 'final' && /^\d+$/.test(parts[1] || '') && /^photo-\d+\.jpg$/i.test(parts[2] || '')) {
    return sendImage(res, path.join(itemDir(Number(parts[1])), 'final', parts[2]), url.searchParams.get('w'));
  }

  if (req.method === 'POST' && url.pathname === '/next-item') {
    if (countPhotos(current) > 0) { claimItem(current); current += 1; } // older phone app: this computer owns it
    drafter.schedule();
    return json(res, 200, { ok: true, currentItem: current });
  }

  // Sent after an item's photos and before /next-item, so it lands beside them.
  if (req.method === 'POST' && url.pathname === '/note') {
    return readBody(req, (body) => {
      const text = body.toString('utf8').trim();
      if (!text) return json(res, 400, { ok: false, error: 'empty note' });
      fs.mkdirSync(itemDir(current), { recursive: true });
      fs.writeFileSync(path.join(itemDir(current), 'note.txt'), text + '\n');
      console.log(`saved item-${pad(current)}/note.txt`);
      json(res, 200, { ok: true, item: current });
    });
  }

  if (req.method === 'POST' && url.pathname === '/photo') {
    return readBody(req, (body) => {
      if (!body.length) return json(res, 400, { ok: false, error: 'empty body' });
      const dir = itemDir(current);
      fs.mkdirSync(dir, { recursive: true });
      const file = `photo-${pad(countPhotos(current) + 1)}.jpg`;
      fs.writeFileSync(path.join(dir, file), body);
      console.log(`saved item-${pad(current)}/${file} (${body.length} bytes)`);
      json(res, 200, { ok: true, item: current, file });
    });
  }

  json(res, 404, { ok: false });
}).listen(PORT, '0.0.0.0', () => {
  console.log(`Depop inbox listening on port ${PORT}, saving to ${INBOX}`);
  console.log(`Dashboard on this PC: http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`Phone app address:    http://${a}:${PORT}`);
});
