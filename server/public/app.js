// Resale HQ computer dashboard: inventory, live AI feed, instructions editor and help. Plain JS, no build step.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v) => (v === '' || v == null || isNaN(Number(v)) ? '' : `$${Number(v).toFixed(Number(v) % 1 ? 2 : 0)}`);
const pad = (n) => String(n).padStart(3, '0');
const days = (iso) => (iso ? Math.floor((Date.now() - new Date(iso)) / 86400000) : null);
const STALE_DAYS = 30;
// Small copies for our own photos; marketplace photo URLs are used as they are.
const sized = (u, w) => (!u ? '' : u.startsWith('/') ? `${u}${u.includes('?') ? '&' : '?'}w=${w}` : u);

const STAGES = [
  ['', 'All'], ['drafting', 'AI drafting'], ['review', 'Needs review'], ['approved', 'Approved'],
  ['in_depop', 'In Depop drafts'], ['listed', 'Listed'], ['sold', 'Sold'], ['problem', 'Problem'], ['stale', 'Stale'],
];
const STAGE_LABEL = Object.fromEntries(STAGES);
const PIPE_LABEL = { 1: 'Sent', 2: 'Turning photos upright', 3: 'Writing draft', 4: 'Ready for review', 5: 'Approved, queued', 6: 'Adding to Depop', 7: 'In Depop drafts' };

let items = [];
let types = [];
let genders = [];
let orders = [];
let costRate = 2.35;
async function loadCostRate() {
  try { costRate = (await api('/api/settings')).costPerLb; if (document.activeElement !== $('#costPerLb')) $('#costPerLb').value = costRate; } catch {}
}
$('#costPerLb').addEventListener('change', async (e) => {
  try { costRate = (await post('/api/settings', { costPerLb: e.target.value })).costPerLb; toast(`Stock cost set to $${costRate}/lb`); loadInventory(); }
  catch (err) { toast(err.message); }
});
let flypSyncedAt = null;
let flyp = { markets: {}, sync: '' };
const MARKETS = [['poshmark', 'Poshmark'], ['vinted', 'Vinted'], ['ebay', 'eBay'], ['mercari', 'Mercari']];
let filter = { source: '', q: '', type: '', gender: '', stage: '', sort: 'new', view: localGet('view') || 'grid' };
let openItem = null;

function localGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 2600);
}

async function api(url, opts = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `server said ${res.status}`);
  return data;
}
const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body || {}) });

// ---------------- Tabs ----------------
$$('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
function showTab(name) {
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('on', t.id === `tab-${name}`));
  localSet('tab', name);
  if (name === 'instructions') loadGem();
  if (name === 'live') { loadState(); loadCommands(); loadModels(); }
  if (name === 'analytics') { loadAnalytics(); loadScorecard(); }
  if (name === 'today') { loadToday(); loadRules(); }
}

// ---------------- Inventory ----------------
const stageOf = (it) => (it.stage === 'listed' && days(it.listedAt) > STALE_DAYS ? 'stale' : it.stage);

async function loadInventory() {
  try {
    const data = await api('/api/inventory');
    items = data.items;
    orders = data.orders || [];
    flypSyncedAt = data.flypSyncedAt;
    if (!types.length) {
      types = data.types; genders = data.genders;
      $('#fType').insertAdjacentHTML('beforeend', types.map((t) => `<option>${esc(t)}</option>`).join(''));
      $('#fGender').insertAdjacentHTML('beforeend', genders.map((g) => `<option>${esc(g)}</option>`).join(''));
    }
    setConn(true);
    renderInventory();
    if (openItem && !$('#drawer').hidden) {
      const fresh = items.find((i) => i.item === openItem.item);
      if (fresh && fresh.status !== openItem.status) renderDrawerStatus(fresh);
    }
  } catch { setConn(false); }
}

function setConn(ok) {
  $('#conn .dot').className = `dot ${ok ? 'ok' : 'bad'}`;
  $('#conn span:last-child').textContent = ok ? 'receiver connected' : 'receiver not reachable';
}

function visible() {
  const q = filter.q.trim().toLowerCase();
  let out = items.filter((it) => {
    if (filter.source && it.source !== filter.source) return false;
    if (filter.type && it.itemType !== filter.type) return false;
    if (filter.gender && it.gender !== filter.gender) return false;
    if (filter.stage === 'stale' ? stageOf(it) !== 'stale' : filter.stage && it.stage !== filter.stage) return false;
    if (q) {
      const hay = [it.title, it.brand, it.size, it.bin, it.notes, it.phoneNote, it.category, it.itemType, `item ${it.item}`].join(' ').toLowerCase();
      if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const num = (v) => (v === '' || v == null ? -1 : Number(v));
  const sorts = {
    new: (a, b) => String(b.addedAt).localeCompare(String(a.addedAt)),
    old: (a, b) => String(a.addedAt).localeCompare(String(b.addedAt)),
    priceHi: (a, b) => num(b.price) - num(a.price),
    priceLo: (a, b) => (num(a.price) < 0 ? 1e9 : num(a.price)) - (num(b.price) < 0 ? 1e9 : num(b.price)),
    brand: (a, b) => (a.brand || '~').localeCompare(b.brand || '~'),
    age: (a, b) => (days(b.listedAt) ?? -1) - (days(a.listedAt) ?? -1),
  };
  return out.sort(sorts[filter.sort]);
}

function renderStats() {
  const unsold = items.filter((i) => i.stage !== 'sold');
  const sold = items.filter((i) => i.stage === 'sold');
  const month = new Date().toISOString().slice(0, 7);
  const soldMonth = sold.filter((i) => (i.soldDate || '').startsWith(month));
  const sum = (arr, f) => arr.reduce((s, i) => s + (Number(f(i)) || 0), 0);
  const profit = sum(sold, (i) => i.soldPrice) - sum(sold, (i) => i.cost);
  const stockCost = sum(unsold, (i) => i.cost);
  const stale = items.filter((i) => stageOf(i) === 'stale').length;
  const review = items.filter((i) => i.stage === 'review').length;
  const avgDays = (() => {
    const d = sold.filter((i) => i.listedAt && i.soldDate).map((i) => (new Date(i.soldDate) - new Date(i.listedAt)) / 86400000);
    return d.length ? Math.round(d.reduce((a, b) => a + b, 0) / d.length) : null;
  })();
  const stats = [
    [unsold.length, 'items in stock'],
    [money(sum(unsold, (i) => i.price)) || '$0', 'stock at list price'],
    [money(stockCost) || '$0', `stock cost (by weight, $${costRate}/lb)`],
    [review, 'waiting for your review'],
    [`${soldMonth.length} · ${money(sum(soldMonth, (i) => i.soldPrice)) || '$0'}`, 'sold this month'],
    [money(profit) || '$0', 'profit on sold items'],
    [avgDays == null ? '–' : `${avgDays} d`, 'average days to sell'],
    [stale, `listed over ${STALE_DAYS} days`],
  ];
  $('#stats').innerHTML = stats.map(([v, l]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
}

function renderChips() {
  const counts = {};
  for (const it of items) { counts[it.stage] = (counts[it.stage] || 0) + 1; if (stageOf(it) === 'stale') counts.stale = (counts.stale || 0) + 1; }
  $('#fStage').innerHTML = STAGES.map(([k, l]) => {
    const c = k ? counts[k] || 0 : items.length;
    if (k && !c && filter.stage !== k) return '';
    return `<button class="chip ${filter.stage === k ? 'on' : ''}" data-stage="${k}">${esc(l)} <span class="muted">${c}</span></button>`;
  }).join('');
  $$('#fStage button').forEach((b) => b.addEventListener('click', () => { filter.stage = b.dataset.stage; renderInventory(); }));
}

function stagePill(it) {
  const s = stageOf(it);
  const label = s === 'drafting' ? PIPE_LABEL[it.pipeline] || 'AI drafting' : STAGE_LABEL[s];
  return `<span class="pill ${s}">${esc(label)}</span>`;
}

function renderInventory() {
  renderStats();
  renderMarketStats();
  if (flyp.markets && Object.keys(flyp.markets).length) renderFlypBar();
  renderChips();
  const list = visible();
  $$('#view button').forEach((b) => b.classList.toggle('on', b.dataset.view === filter.view));
  if (!items.length) { $('#list').innerHTML = '<div class="empty">No items yet. Take photos in the phone app and tap Next item.</div>'; return; }
  if (!list.length) { $('#list').innerHTML = '<div class="empty">Nothing matches these filters.</div>'; return; }
  const typeCell = (it) => `<span class="${it.typeGuessed ? 'guess' : ''}">${esc(it.itemType)}</span>`;
  if (filter.view === 'grid') {
    $('#list').innerHTML = `<div class="grid">${list.map((it) => `
      <div class="tile" data-item="${it.item}">
        ${it.thumb ? `<img loading="lazy" src="${esc(sized(it.thumb, 400))}" alt="">` : '<div class="noimg">synced</div>'}
        <div class="bar"><i class="${it.pipeline === 7 ? 'done' : ''}" style="width:${Math.round(it.pipeline / 7 * 100)}%"></i></div>
        <div class="info">
          <div class="t" title="${esc(it.title)}">${esc(it.title || `Item ${it.item}`)}</div>
          <div class="m"><span>${typeCell(it)} · ${esc(it.gender)}</span><span>${esc(it.size)}</span></div>
          <div class="m"><span>${stagePill(it)}</span><b>${money(it.stage === 'sold' ? it.soldPrice : it.price)}</b></div>
        </div>
      </div>`).join('')}</div>`;
  } else {
    $('#list').innerHTML = `<table><thead><tr><th></th><th>#</th><th>Title</th><th>Type</th><th>Gender</th><th>Size</th><th>Brand</th>
      <th>Price</th><th>Cost</th><th>Stage</th><th>Bin</th><th>Listed</th></tr></thead><tbody>${list.map((it) => `
      <tr data-item="${it.item}"><td>${it.thumb ? `<img loading="lazy" src="${esc(sized(it.thumb, 200))}" alt="">` : '<div class="noimg">synced</div>'}</td><td>${it.source === 'flyp' ? '' : it.item}</td>
      <td>${esc(it.title || `Item ${it.item}`)}</td><td>${typeCell(it)}</td><td>${esc(it.gender)}</td><td>${esc(it.size)}</td>
      <td>${esc(it.brand)}</td><td>${money(it.price)}</td><td>${money(it.cost)}</td><td>${stagePill(it)}</td><td>${esc(it.bin)}</td>
      <td>${it.listedAt ? `${days(it.listedAt)} d` : ''}</td></tr>`).join('')}</tbody></table>`;
  }
  $$('#list [data-item]').forEach((el) => el.addEventListener('click', () => {
    const id = el.dataset.item;
    openDrawer(/^\d+$/.test(id) ? Number(id) : id);
  }));
}

$('#q').addEventListener('input', (e) => { filter.q = e.target.value; renderInventory(); });
$('#fType').addEventListener('change', (e) => { filter.type = e.target.value; renderInventory(); });
$('#fGender').addEventListener('change', (e) => { filter.gender = e.target.value; renderInventory(); });
$('#fSource').addEventListener('change', (e) => { filter.source = e.target.value; renderInventory(); });
$('#fSort').addEventListener('change', (e) => { filter.sort = e.target.value; renderInventory(); });
$$('#view button').forEach((b) => b.addEventListener('click', () => { filter.view = b.dataset.view; localSet('view', filter.view); renderInventory(); }));

// ---------------- Item drawer ----------------
const LISTING = [['title', 'Title', 'wide'], ['price', 'Price (USD)'], ['condition', 'Condition'], ['brand', 'Brand'], ['size', 'Size'],
  ['category', 'Category', 'wide'], ['hashtags', 'Hashtags (5)', 'wide'], ['keywords', 'Keywords (10)', 'wide'], ['description', 'Description', 'wide']];
const CONDITIONS = ['Brand new', 'Like new', 'Used - Excellent', 'Used - Good', 'Used - Fair'];
let draft = null;

async function openDrawer(n) {
  const it = items.find((i) => i.item === n);
  if (!it) return;
  openItem = it;
  draft = null;
  const fromFlyp = it.source === 'flyp';
  ['#dMeta', '#dListing', '#dDelete'].forEach((s) => { $(s).style.display = fromFlyp ? 'none' : ''; });
  $$('#drawer h3').forEach((h) => { h.style.display = fromFlyp ? 'none' : ''; });
  if (fromFlyp) {
    $('#dTitle').textContent = it.title || 'Synced item';
    $('#dPhotos').innerHTML = '';
    $('#dActions').style.display = 'none';
    $('#dRetry').hidden = true;
    $('#dFlyp').innerHTML = '';
    $('#dNotes').innerHTML = `<div class="callout"><b>Listed elsewhere</b>${esc([
      `Status: ${it.stage}`, it.price !== '' ? `Price: ${money(it.price)}` : '', it.listedAt ? `Created: ${it.listedAt}` : '',
      it.flypListedOn.length ? `Listed on: ${it.flypListedOn.join(', ')}` : '',
      it.soldDate ? `Sold ${it.soldDate} on ${it.soldOn} for ${money(it.soldPrice)}` : '',
    ].filter(Boolean).join('\n'))}\n\nThis item was listed outside the phone app, so it is read-only here. Edit it on the marketplace.</div>`;
    $('#drawer').hidden = false;
    return;
  }
  try { draft = (await api(`/draft/${n}`)).draft; } catch {}
  $('#dTitle').textContent = `Item ${n}${it.title ? ` — ${it.title}` : ''}`;
  renderPhotos(draft ? draft.photoUrls : it.photoUrls, !!draft);
  renderMeta(it);
  renderDrawerStatus(it);
  $('#drawer').hidden = false;
}

function renderPhotos(urls, canRotate) {
  const locked = draft && ['filling', 'in_depop'].includes(draft.status);
  $('#dPhotos').innerHTML = (urls || []).map((u, i) => `<div class="ph"><span class="n">${i + 1}</span>
    <img src="${esc(sized(u, 400))}" data-full="${esc(u)}" alt="">${canRotate && !locked ? `<button data-rot="${i + 1}" title="Turn 90° clockwise">↻</button>` : ''}</div>`).join('');
  $$('#dPhotos img').forEach((img) => img.addEventListener('click', () => { $('#lightbox img').src = img.dataset.full; $('#lightbox').hidden = false; }));
  $$('#dPhotos [data-rot]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { const { photoUrls } = await post(`/rotate/${openItem.item}`, { index: Number(b.dataset.rot), degrees: 90 }); renderPhotos(photoUrls, true); }
    catch (e) { toast(`Rotate failed: ${e.message}`); b.disabled = false; }
  }));
}
$('#lightbox').addEventListener('click', () => { $('#lightbox').hidden = true; });

function renderMeta(it) {
  const opt = (list, v) => list.map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('');
  $('#dMeta').innerHTML = `
    <label>Type <select data-m="itemType">${opt(types, it.itemType)}</select></label>
    <label>Gender <select data-m="gender">${opt(genders, it.gender)}</select></label>
    <label>Bin / location <input data-m="bin" value="${esc(it.bin)}" placeholder="e.g. Shelf B2"></label>
    <label>Weight (lb) ${it.weightFrom === 'you' ? '' : `<span class="small">· ${it.weightFrom === 'claude' ? "Claude's estimate" : 'typical for type'}</span>`}
      <input data-m="weightLbs" type="number" step="0.05" min="0" value="${it.weightFrom === 'you' ? esc(it.weightLbs) : ''}" placeholder="${esc(it.weightLbs)}"></label>
    <label>Cost ${it.costEstimated ? `<span class="small">· est. ${esc(it.weightLbs)} lb × $${esc(costRate)}</span>` : ''}
      <input data-m="cost" type="number" step="0.01" min="0" value="${it.costEstimated ? '' : esc(it.cost)}" placeholder="${esc(money(it.cost))}"></label>
    <label>Listed on <input data-m="listedAt" type="date" value="${esc((it.listedAt || '').slice(0, 10))}"></label>
    <label>Sold on <input data-m="soldDate" type="date" value="${esc((it.soldDate || '').slice(0, 10))}"></label>
    <label>Sold price <input data-m="soldPrice" type="number" step="0.01" min="0" value="${esc(it.soldPrice)}"></label>
    <label>Sold where <input data-m="soldOn" value="${esc(it.soldOn)}" placeholder="Depop, eBay, Poshmark…"></label>
    <label>Profit <input disabled value="${it.soldPrice !== '' ? money(it.soldPrice - it.cost) : `if sold at list: ${money((Number(it.price) || 0) - it.cost)}`}"></label>
    <label class="wide">Private notes <textarea data-m="notes" rows="2" placeholder="Only you see these">${esc(it.notes)}</textarea></label>
    <div class="row wide"><button data-quick="listed" class="ghost">Mark listed today</button>
      <button data-quick="sold" class="ghost">Mark sold today</button>
      ${it.phoneNote ? `<span class="muted small">Phone note: ${esc(it.phoneNote)}</span>` : ''}</div>`;
  $$('#dMeta [data-m]').forEach((el) => el.addEventListener('change', () => saveMeta({ [el.dataset.m]: el.value })));
  $$('#dMeta [data-quick]').forEach((b) => b.addEventListener('click', () => {
    const today = new Date().toISOString().slice(0, 10);
    if (b.dataset.quick === 'listed') return saveMeta({ listedAt: today });
    const price = prompt('Sold for how much (USD)?', it.price || '');
    if (price === null) return;
    saveMeta({ soldDate: today, soldPrice: price, listedAt: it.listedAt || today }).then(async () => {
      if (it.status === 'in_depop' && confirm('Also mark it sold and delist it on your other marketplaces?')) {
        try { await post(`/api/flyp/delist/${it.item}`); toast('Mark sold & delist queued'); loadState(); } catch (e) { toast(e.message); }
      }
    });
  }));
}

async function saveMeta(edits) {
  try {
    const { item } = await post(`/api/inventory/${openItem.item}`, edits);
    openItem = item;
    items = items.map((i) => (i.item === item.item ? item : i));
    renderMeta(item);
    renderInventory();
    toast('Saved');
  } catch (e) { toast(`Save failed: ${e.message}`); }
}

function renderDrawerStatus(it) {
  const st = draft ? draft.status : it.status;
  $('#dStatus').textContent = { pending_review: 'needs your review', approved: 'approved, queued for Depop', filling: 'adding to Depop…',
    in_depop: 'in Depop drafts', changes_requested: 'Claude is revising', RESALE_failed: 'Depop step failed', failed: 'draft failed', waiting: 'Claude is working' }[st] || st;
  $('#dStatus').className = `pill ${stageOf(it)}`;
  $('#dRetry').hidden = !['failed', 'RESALE_failed'].includes(st);
  renderFlypBox(it, st);
  const locked = !draft || ['filling', 'in_depop'].includes(st);
  $('#dActions').style.display = draft ? '' : 'none';
  ['#dAsk', '#dApprove', '#dFeedback'].forEach((s) => { $(s).disabled = locked; });
  if (!draft) {
    $('#dNotes').innerHTML = `<div class="callout"><b>${esc(PIPE_LABEL[it.pipeline] || 'Waiting')}</b>Claude hasn't finished this draft yet. Watch the Live AI tab.</div>`;
    $('#dListing').innerHTML = '';
    return;
  }
  const chk = it.check;
  $('#dNotes').innerHTML = (chk ? `<div class="callout check ${chk.verdict === 'ok' ? '' : 'warn'}"><b>Price check vs your own sales</b>${esc(chk.note)}</div>` : '')
    + [['beforePosting', 'Before posting'], ['pricing', 'Pricing'], ['sources', 'Sources']]
    .filter(([k]) => draft[k]).map(([k, l]) => `<div class="callout"><b>${l}</b>${k === 'sources' ? linkify(draft[k]) : esc(draft[k])}</div>`).join('');
  $('#dListing').innerHTML = LISTING.map(([k, l, wide]) => {
    const v = draft[k] ?? '';
    const field = k === 'condition'
      ? `<select data-l="${k}">${[...new Set([v, ...CONDITIONS])].filter(Boolean).map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`
      : k === 'description' ? `<textarea data-l="${k}" rows="7">${esc(v)}</textarea>`
        : `<input data-l="${k}" value="${esc(v)}">`;
    return `<label class="${wide || ''}">${l}${field}</label>`;
  }).join('');
  $$('#dListing [data-l]').forEach((el) => { el.disabled = locked; });
}
// Marketplace crosslisting: only after the seller has published the Depop draft themselves.
function renderFlypBox(it, st) {
  const f = it.flyp || {};
  const box = $('#dFlyp');
  if (st !== 'in_depop') { box.innerHTML = ''; return; }
  const listed = (f.listedOn || it.flypListedOn || []).map((m) => `<span class="mkt">${esc(m)}</span>`).join('');
  const skipped = Object.entries(f.skipped || {}).map(([m, why]) => `${m}: ${why}`).join('; ');
  if (f.crosslist === 'requested' || f.crosslist === 'running') {
    box.innerHTML = `<div class="flypBox"><b>Crosslisting…</b> to ${esc((f.markets || []).join(', '))}. Watch the Live AI tab.</div>`;
    return;
  }
  const status = f.crosslist === 'done' ? `<p>Crosslisted ${listed || '(no marketplaces confirmed)'}${skipped ? `<br><span class="muted small">Skipped: ${esc(skipped)}</span>` : ''}</p>`
    : f.crosslist === 'failed' ? `<p class="muted">Last crosslist failed: ${esc(f.note || '')}</p>` : '';
  box.innerHTML = `<div class="flypBox"><b>Marketplace crosslisting</b>${status}
    <p class="small muted">Publish the draft in Depop first. Then pick marketplaces and crosslist.</p>
    <p class="small muted">Ticked by your selling rules for this price; change them if you like.</p>
    <div class="row">${MARKETS.map(([k, l]) => `<label><input type="checkbox" data-mk="${k}" ${(it.check ? it.check.markets.includes(k) : flyp.markets[k]) ? 'checked' : ''}> ${l}</label>`).join('')}
    <button class="primary" id="crossBtn">${f.crosslist === 'done' ? 'Crosslist again' : 'I published it on Depop → Crosslist'}</button></div></div>`;
  $('#crossBtn').addEventListener('click', async () => {
    const markets = $$('#dFlyp [data-mk]').filter((c) => c.checked).map((c) => c.dataset.mk);
    if (!markets.length) return toast('Pick at least one marketplace');
    try { await post(`/api/flyp/crosslist/${it.item}`, { markets }); toast(`Crosslist queued: ${markets.join(', ')}`); closeDrawer(); loadInventory(); loadState(); }
    catch (e) { toast(`Failed: ${e.message}`); }
  });
}

// ---------------- Marketplace bar ----------------
async function loadFlyp() {
  try { flyp = await api('/api/flyp'); renderFlypBar(); } catch {}
}
function renderFlypBar() {
  const s = flyp.sync;
  $('#flypSync').textContent = s === 'requested' || s === 'running' ? 'syncing…'
    : s === 'failed' ? `last sync failed: ${flyp.syncNote}` : flypSyncedAt ? `synced ${new Date(flypSyncedAt).toLocaleString()}` : 'not synced yet';
  $('#flypSyncBtn').disabled = s === 'requested' || s === 'running';
  const e = flyp.ext || {};
  $('#extStatus').innerHTML = e.online ? '<span style="color:#2a2">●</span> <span class="muted">extension connected (no AI used)</span>'
    : e.installed ? '<span style="color:#c33">●</span> <span class="muted">extension not reachable: open Chrome</span>'
    : '<span class="muted">sync reads your marketplaces with Claude</span>';
  const p = flyp.posh || {};
  $('#poshStatus').textContent = p.running ? 'poshmark sharing…' : p.total ? `poshmark bot: ${p.total} shared${p.lastRun ? ` (last ${new Date(p.lastRun).toLocaleString()})` : ''}` : 'poshmark bot: never run';
  $('#poshBtn').disabled = !!p.running;
  $('#flypMarkets').innerHTML = MARKETS.map(([k, l]) => `<label><input type="checkbox" data-gm="${k}" ${flyp.markets[k] ? 'checked' : ''}> ${l}</label>`).join('');
  $$('#flypMarkets [data-gm]').forEach((c) => c.addEventListener('change', async () => {
    const m = Object.fromEntries($$('#flypMarkets [data-gm]').map((x) => [x.dataset.gm, x.checked]));
    try { flyp.markets = (await post('/api/flyp/markets', m)).markets; toast('Default marketplaces saved'); } catch (e) { toast(e.message); }
  }));
}
$('#flypSyncBtn').addEventListener('click', async () => { await post('/api/flyp/sync'); toast('Marketplace sync queued'); loadFlyp(); loadState(); });
$('#poshBtn').addEventListener('click', async () => { await post('/api/flyp/posh'); toast('Poshmark share bot queued'); loadFlyp(); loadState(); });

function renderMarketStats() {
  const live = orders.filter((o) => o.status !== 'cancelled');
  if (!live.length) { $('#mktStats').innerHTML = ''; return; }
  const by = {};
  for (const o of live) { const k = o.marketplace || 'other'; by[k] = by[k] || { n: 0, rev: 0 }; by[k].n += 1; by[k].rev += Number(o.soldPrice) || 0; }
  $('#mktStats').innerHTML = `<div class="stats">${Object.entries(by).sort((a, b) => b[1].rev - a[1].rev).map(([k, v]) =>
    `<div class="stat"><b>${money(v.rev) || '$0'}</b><span><span class="mkt">${esc(k)}</span>${v.n} sold · avg ${money(v.rev / v.n)}</span></div>`).join('')}</div>`;
}

const linkify = (text) => esc(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');

async function sendReview(status) {
  const body = { status, feedback: status === 'changes_requested' ? $('#dFeedback').value.trim() : '' };
  if (status === 'changes_requested' && !body.feedback) return toast('Type what you want changed first');
  $$('#dListing [data-l]').forEach((el) => { body[el.dataset.l] = el.value; });
  try {
    await post(`/draft/${openItem.item}`, body);
    toast(status === 'approved' ? 'Approved — queued for Depop' : 'Sent to Claude for changes');
    $('#dFeedback').value = '';
    closeDrawer();
    loadInventory();
  } catch (e) { toast(`Failed: ${e.message}`); }
}
$('#dApprove').addEventListener('click', () => sendReview('approved'));
$('#dAsk').addEventListener('click', () => sendReview('changes_requested'));
$('#dRetry').addEventListener('click', async () => { await post(`/api/retry/${openItem.item}`); toast('Queued again'); closeDrawer(); loadInventory(); });
$('#dDelete').addEventListener('click', async () => {
  if (!confirm(`Delete item ${openItem.item}? It moves to inbox\\_deleted on this PC. Nothing in Depop is touched.`)) return;
  try { await api(`/draft/${openItem.item}`, { method: 'DELETE' }); toast('Deleted'); closeDrawer(); loadInventory(); }
  catch (e) { toast(`Delete failed: ${e.message}`); }
});
function closeDrawer() { $('#drawer').hidden = true; openItem = null; }
$('#dClose').addEventListener('click', closeDrawer);
$('#drawer').addEventListener('click', (e) => { if (e.target.id === 'drawer') closeDrawer(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (!$('#lightbox').hidden) $('#lightbox').hidden = true; else closeDrawer(); } });

// ---------------- Today ----------------
const thumbHtml = (u) => (u ? `<img src="${esc(sized(u, 200))}" alt="">` : '<div class="noimg">—</div>');
async function loadToday() {
  let t;
  try { t = await api('/api/today'); } catch { return; }
  $('#shipCount').textContent = t.ship.length ? `${t.ship.length} order${t.ship.length === 1 ? '' : 's'}${t.flypSyncedAt ? ` · synced ${new Date(t.flypSyncedAt).toLocaleString()}` : ''}` : '';
  $('#tShip').innerHTML = t.ship.length ? t.ship.map((o) => `<div class="trow">${thumbHtml(o.imageUrl)}
    <div class="tt"><b>${esc(o.title)}</b><span class="muted small">Sold ${esc(o.soldDate)} on <span class="mkt">${esc(o.marketplace)}</span> for ${money(o.price)}${o.bin ? ` · bin <b style="display:inline">${esc(o.bin)}</b>` : ''}</span></div>
    ${o.urgent ? `<span class="pill problem">${o.daysSince} days ago: ship now</span>` : `<span class="pill">${o.daysSince === 0 ? 'today' : `${o.daysSince} day${o.daysSince === 1 ? '' : 's'} ago`}</span>`}</div>`).join('')
    : '<p class="muted">Nothing waiting to ship (as of the last marketplace sync).</p>';
  $('#tReview').innerHTML = t.review.length ? t.review.map((r) => `<div class="trow" data-open="${r.item}" style="cursor:pointer">${thumbHtml(r.thumb)}
    <div class="tt"><b>${esc(r.title || `Item ${r.item}`)}</b><span class="muted small">${money(r.price)}${r.check && r.check.suggested ? ` · your level ${money(r.check.suggested)}` : ''}</span></div>
    ${r.check && r.check.verdict !== 'ok' ? `<span class="pill stale">${esc(r.check.verdict)}</span>` : ''}</div>`).join('')
    : '<p class="muted">No drafts waiting.</p>';
  $('#tCross').innerHTML = t.crosslist.length ? t.crosslist.map((c) => `<div class="trow" data-open="${c.item}" style="cursor:pointer">${thumbHtml(c.thumb)}
    <div class="tt"><b>${esc(c.title)}</b><span class="muted small">${money(c.price)} · ${c.markets.map((m) => `<span class="mkt">${esc(m)}</span>`).join('')}</span></div></div>`).join('')
    : '<p class="muted">Nothing waiting.</p>';
  // "Crosslist everything I posted": one press for every item in Depop drafts (drafter.runPostedBatch).
  $('#tPosted').innerHTML = t.postedRunning
    ? `<span class="pill review">Crosslisting ${t.postedRunning} posted item${t.postedRunning === 1 ? '' : 's'}… watch Live AI</span>`
    : t.postedCandidates
      ? `<button class="primary" id="postedBtn">Crosslist everything I posted (${t.postedCandidates} in Depop drafts)</button>`
      : '';
  const pb = $('#postedBtn');
  if (pb) pb.addEventListener('click', async () => {
    if (!confirm('Crosslist every item you have published on Depop?\n\nClaude checks Depop, lists the posted ones on eBay + Poshmark (drafts are left alone), then lists each on Vinted one at a time. Posted items move to Listed.')) return;
    try { const r = await post('/api/flyp/crosslist-posted'); toast(`Queued ${r.items.length} item(s); Claude checks which are posted`); loadToday(); loadState(); }
    catch (e) { toast(e.message); }
  });
  $('#tStuck').innerHTML = t.stuck.length ? t.stuck.map((s) => `<div class="trow" data-open="${s.item}" style="cursor:pointer"><div class="tt"><b>${esc(s.title || `Item ${s.item}`)}</b>
    <span class="muted small">${esc(s.status)}${s.note ? `: ${esc(s.note)}` : ''}</span></div><span class="pill problem">open</span></div>`).join('')
    : `<p class="muted">All good. Mercari slots free: ${t.mercariSlots}.</p>`;
  $$('#tab-today [data-open]').forEach((el) => el.addEventListener('click', () => openDrawer(Number(el.dataset.open))));
}

async function loadRules() {
  try {
    const s = await api('/api/settings');
    if (document.activeElement !== $('#rMinProfit')) $('#rMinProfit').value = s.minProfit;
    if (document.activeElement !== $('#rThreshold')) $('#rThreshold').value = s.channelThreshold;
    if (document.activeElement !== $('#rCostLb')) $('#rCostLb').value = s.costPerLb;
    if (document.activeElement !== $('#rAutoHours')) $('#rAutoHours').value = s.flypAutoHours;
    if (document.activeElement !== $('#rPoshHours')) $('#rPoshHours').value = s.poshBotHours;
    $('#rNote').textContent = `New items under $${s.channelThreshold} go to Depop, Vinted and Mercari (while slots last); $${s.channelThreshold}+ also go to Poshmark and eBay.`;
  } catch {}
}
[['#rMinProfit', 'minProfit'], ['#rThreshold', 'channelThreshold'], ['#rCostLb', 'costPerLb'], ['#rAutoHours', 'flypAutoHours'], ['#rPoshHours', 'poshBotHours']].forEach(([sel, key]) => $(sel).addEventListener('change', async (e) => {
  try { const s = await post('/api/settings', { [key]: e.target.value }); costRate = s.costPerLb; toast('Selling rules saved'); loadRules(); loadToday(); }
  catch (err) { toast(err.message); }
}));

// ---------------- Analytics ----------------
let aDays = Number(localGet('aDays') ?? 30);
$$('#aRange button').forEach((b) => {
  b.classList.toggle('on', Number(b.dataset.days) === aDays);
  b.addEventListener('click', () => {
    aDays = Number(b.dataset.days); localSet('aDays', aDays);
    $$('#aRange button').forEach((x) => x.classList.toggle('on', x === b));
    loadAnalytics();
  });
});

const barRows = (rows) => {
  if (!rows.length) return '<p class="muted">No sales in this range.</p>';
  const max = Math.max(...rows.map((r) => r.revenue), 1);
  return rows.map((r) => `<div class="brow" title="${esc(`${r.key}: ${r.sold} sold, revenue ${money(r.revenue)}, profit ${money(r.profit)}, avg ${money(r.avg)}`)}">
    <span class="bk">${esc(r.key)}</span>
    <span class="bt"><i style="width:${(r.revenue / max) * 100}%"></i><b style="width:${(Math.max(r.profit, 0) / max) * 100}%"></b></span>
    <span class="bv">${money(r.revenue)} · ${r.sold} · avg ${money(r.avg)}</span></div>`).join('')
    + '<div class="legend"><span><i style="background:var(--blue)"></i>revenue</span><span><i style="background:var(--green)"></i>profit</span><span>· items sold · average price</span></div>';
};

async function loadAnalytics() {
  let a;
  try { a = await api(`/api/analytics?days=${aDays}`); } catch { return; }
  const t = a.totals;
  $('#aSynced').textContent = (a.usingReport ? `Sales report from ${new Date(a.reportAt).toLocaleString()} (with fees)`
    : a.syncedAt ? `Marketplace orders from ${new Date(a.syncedAt).toLocaleString()} (no fee data yet: sync to add it)` : 'Run a marketplace sync to load sales');
  aLast = a;
  $('#aTotals').innerHTML = [
    [money(t.revenue) || '$0', 'revenue'], [money(t.profit) || '$0', `profit after goods ${money(t.goods) || '$0'} + fees/shipping ${money(t.fees) || '$0'}`],
    [t.sold, 'items sold'], [money(t.avg) || '–', 'average sale price'],
    [t.avgDaysToSell == null ? '–' : `${t.avgDaysToSell} d`, 'average days to sell'],
    [t.pendingShipping, 'waiting to ship'], [t.cancelled, 'cancelled'], [t.listings, 'active listings on marketplaces'],
  ].map(([v, l]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
  const max = Math.max(...a.weeks.map((w) => w.revenue), 1);
  $('#aWeeks').innerHTML = a.weeks.length ? a.weeks.map((w) => `<div class="wk" title="${esc(`Week of ${w.week}: ${w.sold} sold, revenue ${money(w.revenue)}, profit ${money(w.profit)}`)}">
      <div class="bars"><i style="height:${(w.revenue / max) * 100}%"></i><b style="height:${(Math.max(w.profit, 0) / max) * 100}%"></b></div>
      <span>${esc(new Date(`${w.week}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</span></div>`).join('')
    : '<p class="muted">No sales in this range.</p>';
  $('#aMarket').innerHTML = barRows(a.byMarketplace);
  $('#aType').innerHTML = barRows(a.byType);
  $('#aGender').innerHTML = barRows(a.byGender);
  $('#aRecent').innerHTML = a.recent.length ? `<table><thead><tr><th>Date</th><th>Item</th><th>Where</th><th>Price</th><th>Goods</th><th>Fees</th><th>Profit</th><th>Days</th></tr></thead><tbody>${a.recent.map((s) => `
    <tr><td>${esc(s.date)}</td><td>${esc(s.title.slice(0, 70))}</td><td><span class="mkt">${esc(s.marketplace)}</span></td><td>${money(s.price)}</td>
    <td>${money(s.goods)}</td><td>${money(s.fees)}</td><td>${money(s.price - s.cost)}</td><td>${s.daysToSell ?? ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No sales in this range.</p>';
}

async function loadScorecard() {
  let s;
  try { s = await api('/api/scorecard'); } catch { return; }
  const cls = { 'Buy more': 'buy', Good: 'good', 'Skip unless special': 'skip' };
  const table = (rows) => (rows.length ? `<table><thead><tr><th></th><th>Sold</th><th>Median</th><th>Profit/lb</th><th>Sell-through</th><th></th></tr></thead><tbody>${rows.map((r) => `
    <tr><td style="text-transform:capitalize">${esc(r.key)}</td><td>${r.sold}</td><td>${money(r.median)}</td><td>${money(r.profitPerLb)}</td>
    <td>${r.sellThrough}%</td><td><span class="pill ${cls[r.verdict]}">${esc(r.verdict)}</span></td></tr>`).join('')}</tbody></table>` : '<p class="muted">Not enough sales yet.</p>');
  $('#sType').innerHTML = table(s.byType);
  $('#sBrand').innerHTML = table(s.byBrand);
}

// Spreadsheet of the sales in the chosen range (opens in Excel / Google Sheets).
let aLast = null;
$('#aExport').addEventListener('click', () => { window.location.href = `/api/analytics.csv?days=${aDays}`; });

// ---------------- Live AI ----------------
const KIND = { custom: 'Your command', orient: 'Turning photos upright', draft: 'Writing drafts', fill: 'Adding to Depop', crosslist: 'Crosslisting on marketplaces', postcross: 'Crosslisting posted items (eBay + Poshmark)',
  delist: 'Mark sold & delist', poshshare: 'Poshmark share bot', sync: 'Reading marketplace listings & sales' };
const itemsText = (arr) => (arr[0] === 'cmd' ? `${arr.length} waiting` : arr.map((n) => (n === 'all' ? 'all' : `#${n}`)).join(', ') || '—');
let state = null;

async function loadState() {
  try { state = await api('/api/state'); renderState(); } catch {}
}

function renderState() {
  if (!state) return;
  const act = state.active || (state.running ? [state.running] : []);
  $('#liveDot').className = `dot ${act.length ? 'busy' : state.paused ? 'bad' : 'ok'}`;
  const mins = (r) => Math.max(0, Math.round((Date.now() - new Date(r.startedAt)) / 60000));
  const lim = state.limits || {};
  $('#nowCard').innerHTML = `<h3>Right now${act.length > 1 ? ` · ${act.length} runs` : ''}</h3>
    ${act.length ? act.map((r) => `<div class="now">${esc(KIND[r.kind] || r.kind)} — ${esc(itemsText(r.items))} <span class="muted small">${mins(r)} min</span></div>`).join('')
      : `<div class="now">${state.paused ? 'Paused' : state.waiting ? 'Starting shortly…' : 'Idle (no tokens used)'}</div>`}
    <p class="muted">${state.paused ? (act.length ? 'Runs already going will finish; no new ones start until you resume.' : 'No new AI runs will start until you resume.')
      : `Claude starts automatically when there is work · up to ${lim.total || 4} at once (${lim.chrome || 2} in Chrome).`}</p>
    <button id="pauseBtn" class="${state.paused ? 'primary' : ''}">${state.paused ? 'Resume AI work' : 'Pause AI work'}</button>`;
  $('#pauseBtn').addEventListener('click', async () => { await post('/api/pause', { paused: !state.paused }); loadState(); });
  if (state.limits) {
    if (document.activeElement !== $('#limTotal')) $('#limTotal').value = state.limits.total;
    if (document.activeElement !== $('#limChrome')) $('#limChrome').value = state.limits.chrome;
  }
  const q = state.queue;
  const rows = [['Your commands', (q.commands || []).map(() => 'cmd')], ['Turn upright', q.orient], ['Write draft', q.draft], ['Add to Depop', q.fill], ['Crosslist posted (batch)', q.postcross || []], ['Crosslist', q.crosslist || []],
    ['Mark sold & delist', q.delist || []], ['Poshmark share bot', q.poshshare ? ['all'] : []], ['Marketplace sync', q.sync ? ['all'] : []]];
  $('#queue').innerHTML = rows.some(([, a]) => a.length)
    ? rows.filter(([, a]) => a.length).map(([l, a]) => `<div class="qrow"><span>${l}</span><span>${esc(itemsText(a))}</span></div>`).join('')
    : '<p class="muted">Nothing waiting.</p>';
  $('#failed').innerHTML = state.failed.length
    ? state.failed.map((f) => `<div class="qrow"><span>#${f.item} · ${esc(f.steps.join(', '))}</span><button data-retry="${f.item}">Retry</button></div>`).join('')
    : '<p class="muted">No failures.</p>';
  $$('#failed [data-retry]').forEach((b) => b.addEventListener('click', async () => { await post(`/api/retry/${b.dataset.retry}`); toast('Queued again'); loadState(); }));
  const total = state.runs.reduce((s, x) => s + (x.cost || 0), 0);
  $('#runs').innerHTML = state.runs.length ? `<p class="muted small">Last ${state.runs.length} runs cost about $${total.toFixed(2)} in total.</p>
    <table><thead><tr><th>When</th><th>Step</th><th>Items</th><th>Time</th><th>Cost</th><th>Result</th></tr></thead><tbody>${state.runs.map((x) => `
    <tr><td>${esc(new Date(x.startedAt).toLocaleString())}</td><td>${esc(KIND[x.kind] || x.kind)}</td><td>${esc(itemsText(x.items))}</td>
    <td>${Math.max(1, Math.round((new Date(x.endedAt) - new Date(x.startedAt)) / 60000))} min</td><td>${x.cost ? `$${x.cost.toFixed(3)}` : ''}</td>
    <td>${x.ok ? '<span class="pill in_depop">ok</span>' : `<span class="pill problem" title="${esc(x.why)}">problem</span>`}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No runs recorded yet.</p>';
}

function addFeed(ev) {
  const box = $('#feed');
  const div = document.createElement('div');
  div.className = ev.kind;
  div.innerHTML = `<span class="t">${esc(new Date(ev.at).toLocaleTimeString())}</span>${esc(ev.text)}`;
  box.appendChild(div);
  while (box.children.length > 600) box.firstChild.remove();
  if ($('#feedFollow').checked) box.scrollTop = box.scrollHeight;
  if (ev.kind === 'run-end' || /command/.test(ev.text)) loadCommands();
  if (['run-start', 'run-end'].includes(ev.kind) ||/item-\d+ (is in Depop|photos ordered|deleted|crosslisted)|draft item-|marketplace sync|share bot/.test(ev.text)) { loadState(); loadInventory(); loadFlyp(); }
}
$('#feedTools').addEventListener('change', (e) => $('#feed').classList.toggle('hideTools', !e.target.checked));

function connectFeed() {
  const es = new EventSource('/api/events');
  es.onmessage = (m) => { try { addFeed(JSON.parse(m.data)); } catch {} };
  es.onopen = () => { $('#feed').innerHTML = ''; setConn(true); };
  es.onerror = () => setConn(false);
}

// ---------------- Ask Claude + models ----------------
const STEPS = [['orient', 'Turning photos upright'], ['draft', 'Writing drafts'], ['fill', 'Adding to Depop'], ['flyp', 'Crosslist & delist'], ['sync', 'Marketplace sync'], ['custom', 'Your commands']];
let modelsNow = {};

async function loadCommands() {
  let list = [];
  try { list = (await api('/api/commands')).commands; } catch { return; }
  const label = { queued: 'waiting', running: 'working…', done: 'done', failed: 'failed', cancelled: 'cancelled' };
  $('#cmdList').innerHTML = list.map((c) => `<div class="cmd">
    <div class="row"><span class="q">${esc(c.text)}</span>
      <span class="pill ${c.status === 'done' ? 'in_depop' : c.status === 'failed' ? 'problem' : c.status === 'running' ? 'review' : ''}">${label[c.status] || c.status}</span>
      ${c.chrome ? '<span class="muted small">Chrome</span>' : ''}
      <span class="muted small">${esc(new Date(c.at).toLocaleString())}</span>
      ${c.status === 'queued' ? `<button class="ghost" data-cancel="${esc(c.id)}">Cancel</button>` : ''}</div>
    ${c.reply ? `<div class="a">${esc(c.reply)}</div>` : ''}</div>`).join('');
  $$('#cmdList [data-cancel]').forEach((b) => b.addEventListener('click', async () => { await post(`/api/commands/${b.dataset.cancel}/cancel`); loadCommands(); }));
}
$('#cmdSend').addEventListener('click', async () => {
  const text = $('#cmdText').value.trim();
  if (!text) return toast('Type a command first');
  try {
    await post('/api/commands', { text, chrome: $('#cmdChrome').checked });
    $('#cmdText').value = '';
    toast('Sent to Claude — watch the live feed below');
    loadCommands(); loadState();
  } catch (e) { toast(e.message); }
});
$('#cmdText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#cmdSend').click(); });

[['#limTotal', 'maxParallel'], ['#limChrome', 'maxChrome']].forEach(([sel, key]) => $(sel).addEventListener('change', async (e) => {
  try { const r = await post('/api/limits', { [key]: e.target.value }); toast(`Up to ${r.limits.total} runs at once, ${r.limits.chrome} in Chrome`); loadState(); }
  catch (err) { toast(err.message); }
}));

async function loadModels() {
  try { modelsNow = (await api('/api/models')).models; } catch { return; }
  const opt = (list, v) => list.map((o) => `<option value="${o}" ${o === v ? 'selected' : ''}>${o[0].toUpperCase()}${o.slice(1)}</option>`).join('');
  $('#models').innerHTML = STEPS.map(([k, l]) => `<label>${l}
    <span class="row"><select data-mm="${k}">${opt(['sonnet', 'opus', 'haiku'], modelsNow[k].model)}</select>
    <select data-me="${k}">${opt(['low', 'medium', 'high'], modelsNow[k].effort)}</select></span></label>`).join('');
  $('#cmdModel').textContent = `uses ${modelsNow.custom.model} · ${modelsNow.custom.effort}`;
  $$('#models select').forEach((s) => s.addEventListener('change', async () => {
    const m = Object.fromEntries(STEPS.map(([k]) => [k, { model: $(`[data-mm="${k}"]`).value, effort: $(`[data-me="${k}"]`).value }]));
    try { modelsNow = (await post('/api/models', m)).models; $('#cmdModel').textContent = `uses ${modelsNow.custom.model} · ${modelsNow.custom.effort}`; toast('AI model saved'); }
    catch (e) { toast(e.message); loadModels(); }
  }));
}

// ---------------- Instructions ----------------
let gem = 'baseline';
$$('#gemPick button').forEach((b) => b.addEventListener('click', () => {
  gem = b.dataset.gem;
  $$('#gemPick button').forEach((x) => x.classList.toggle('on', x === b));
  $('#gemHint').innerHTML = gem === 'baseline'
    ? 'Add rules you want on every item under <b>### Standing corrections</b>, one bullet each.'
    : gem === 'market' ? 'What drives resale prices, category baselines, brand tiers, and how to price with no direct comps. Read by every draft.'
    : gem === 'mpSync' ? 'Read-only runbook for marketplace syncs: what each marketplace page is read and what _sync-incoming.json gets written.'
      : gem.startsWith('mp') ? 'Steps Claude follows for this marketplace when listing, delisting and checking for duplicates.'
        : gem === 'flyp' ? 'Steps Claude follows on every marketplace run: dup checks, filling from draft.json, done checks, never-rules.'
          : 'Step-by-step notes Claude follows when it creates the Depop draft in Chrome.';
  loadGem();
}));
async function loadGem() {
  try { $('#gemText').value = (await api(`/api/gem/${gem}`)).text; $('#gemMsg').textContent = ''; }
  catch (e) { $('#gemMsg').textContent = e.message; }
}
$('#gemSave').addEventListener('click', async () => {
  try { await post(`/api/gem/${gem}`, { text: $('#gemText').value }); $('#gemMsg').textContent = `Saved ${new Date().toLocaleTimeString()}`; }
  catch (e) { $('#gemMsg').textContent = `Not saved: ${e.message}`; }
});

// ---------------- Help: connect box ----------------
async function loadInfo() {
  try {
    const info = await api('/api/info');
    const addrs = info.addresses.map((a) => `http://${a}:${info.port}`);
    const up = await api('/api/update').catch(() => ({}));
    $('#helpConnect').innerHTML = `<h2>Connect your phone</h2>
      <p>On the phone tap the bar at the top (<b>Computers</b>) → <b>Find computers on this Wi-Fi</b>, or type this address there:</p>
      ${addrs.map((a) => `<div class="addr">${esc(a)}</div>`).join('') || '<p>No network address found. Is this PC on Wi-Fi?</p>'}
      <p class="muted small">Items are saved in <code>${esc(info.inbox)}</code>. The phone and this computer must be on the same Wi-Fi.</p>
      <p class="muted small">This computer runs Resale HQ <b>${esc(up.version || '?')}</b>. It checks GitHub on startup and updates itself
        when a newer build is published; without internet, plug the phone into that computer (package in <code>Download\\Resale HQ</code>).</p>`;
  } catch {}
}

// ---------------- Updates (GitHub auto-update, phone over USB) ----------------
async function loadUpdate() {
  let u;
  try { u = await api('/api/update'); } catch { return; }
  const bar = $('#updateBar');
  if (u.status === 'copying' || u.status === 'installing') {
    bar.hidden = false; bar.innerHTML = `<span>${esc(u.note)}</span>`; return;
  }
  if (u.remote && u.remote.newer) {
    bar.hidden = false;
    bar.innerHTML = `<span>GitHub has Resale HQ <b>${esc(u.remote.version)}</b> (this computer has ${esc(u.version)}).
      Your items are kept; instruction files you edited are backed up.${u.status === 'failed' ? ` <i>Last try failed: ${esc(u.note)}</i>` : ''}</span>
      <button class="primary" id="updateRemoteBtn">Update from GitHub</button>`;
    $('#updateRemoteBtn').addEventListener('click', async () => {
      $('#updateRemoteBtn').disabled = true;
      try { await post('/api/update/remote'); toast('Updating… Resale HQ will close and reopen'); }
      catch (e) { toast(e.message); }
      loadUpdate();
    });
    return;
  }
  if (u.usb && u.usb.newer) {
    bar.hidden = false;
    bar.innerHTML = `<span><b>${esc(u.usb.device)}</b> has a newer Resale HQ (${esc(u.usb.version)}; this computer has ${esc(u.version)}).
      Your items are kept; instruction files you edited are backed up.${u.status === 'failed' ? ` <i>Last try failed: ${esc(u.note)}</i>` : ''}</span>
      <button class="primary" id="updateBtn">Update from your phone</button>`;
    $('#updateBtn').addEventListener('click', async () => {
      $('#updateBtn').disabled = true;
      try { await post('/api/update/usb'); toast('Updating… Resale HQ will close and reopen'); }
      catch (e) { toast(e.message); }
      loadUpdate();
    });
    return;
  }
  bar.hidden = true;
}

// ---------------- Start ----------------
showTab(localGet('tab') || 'today');
loadInventory();
loadState();
loadInfo();
loadFlyp();
loadCostRate();
connectFeed();
setInterval(loadFlyp, 15000);
setInterval(loadInventory, 15000);
setInterval(loadState, 10000);
loadUpdate();
setInterval(loadUpdate, 10000);
