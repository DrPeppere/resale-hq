# Flyp reading scripts (used by Sync Flyp)

These scripts only READ the Flyp pages and save one file to Downloads. Run each exactly as written with the
javascript tool on the tools.joinflyp.com tab. Do not write or run any other JavaScript.

## Script A: collect every page of the current list (My items or Orders)
Run on /my-items and again on /orders, after setting the page size to 100. It walks the pages with Flyp's own
"Next Page" button and returns a short summary.

```js
(async () => {
  const onOrders = location.pathname.startsWith('/orders');
  const key = onOrders ? '__dlOrders' : '__dlItems';
  const grab = () => [...document.querySelectorAll('.single-item-card')].map((c) => {
    const lines = c.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
    const photo = c.querySelector('img[src*="cloudfront"]');
    if (onOrders) {
      const title = lines.find((l) => l !== 'SOLD') || '';
      const soldOn = (lines.find((l) => /^Sold on:/.test(l)) || '').replace('Sold on:', '').trim();
      const price = (lines.find((l) => /^Sold price:/.test(l)) || '');
      const m = price.match(/\$([\d,.]+)/); const b = price.match(/Bundle total: \$([\d,.]+)/);
      const view = (lines.find((l) => /^View on /.test(l)) || '').replace('View on ', '');
      const status = lines.find((l) => /^(Pending Shipping|Shipped|Complete|Cancelled)$/i.test(l)) || '';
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
  const all = [];
  for (let page = 0; page < 60; page++) {
    await new Promise((r) => setTimeout(r, 2500));
    all.push(...grab());
    const next = document.querySelector('li[title="Next Page"]');
    if (!next || next.classList.contains('ant-pagination-disabled') || next.getAttribute('aria-disabled') === 'true') break;
    next.click();
  }
  window[key] = all;
  return { list: onOrders ? 'orders' : 'items', rows: all.length, withPhoto: all.filter((x) => x.imageUrl).length };
})()
```

## Script B: save what was collected
Run once at the end, on either page. Chrome saves `flyp-sync.json` to Downloads; the receiver imports it.

```js
(() => {
  const data = JSON.stringify({ items: window.__dlItems || [], orders: window.__dlOrders || [] });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = 'flyp-sync.json';
  document.body.appendChild(a); a.click(); a.remove();
  return { items: (window.__dlItems || []).length, orders: (window.__dlOrders || []).length };
})()
```

Note: navigating between /my-items and /orders inside Flyp keeps the page's memory only if you use Flyp's own top
tabs (Crosslister, Orders), not the address bar. Click the tabs.
