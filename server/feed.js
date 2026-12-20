// Live activity feed for the computer dashboard: every console line plus what Claude is doing during a run.
// Keeps the last few hundred events in memory and pushes new ones to open dashboards (Server-Sent Events).
const MAX = 400;
const events = [];
const clients = new Set();
let seq = 0;

function push(kind, text, extra = {}) {
  const ev = { id: ++seq, at: new Date().toISOString(), kind, text: String(text), ...extra };
  events.push(ev);
  if (events.length > MAX) events.shift();
  const line = `id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(line);
  return ev;
}

// Mirror console.log into the feed so every existing receiver message shows up on the dashboard.
const origLog = console.log;
console.log = (...args) => {
  origLog(...args);
  push('log', args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
};

function subscribe(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  for (const ev of events) res.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

module.exports = { push, subscribe, recent: () => events.slice() };
