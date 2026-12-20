// Serves release/resale-hq.zip on the home network so another computer can download it.
// Run: node release\serve-download.js   then open http://<this PC's address>:8791 on the other computer.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 8791;
const ZIP = path.join(__dirname, 'resale-hq.zip');

http.createServer((req, res) => {
  if (req.url === '/resale-hq.zip') {
    const size = fs.statSync(ZIP).size;
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': size, 'Content-Disposition': 'attachment; filename="resale-hq.zip"' });
    console.log(`download started by ${req.socket.remoteAddress}`);
    return fs.createReadStream(ZIP).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Resale HQ download</title>
<body style="font:16px system-ui;background:#111;color:#eee;padding:30px;max-width:640px;margin:auto">
<h1>Resale HQ</h1><p><a style="color:#fff;background:#e63946;padding:12px 18px;border-radius:24px;text-decoration:none" href="/resale-hq.zip">Download resale-hq.zip (${Math.round(fs.statSync(ZIP).size / 1048576)} MB)</a></p>
<ol><li>Unzip it somewhere permanent (for example Documents).</li><li>Install Claude Code and run <code>claude</code> once to sign in.</li>
<li>In Chrome install Claude in Chrome and sign in to Depop and Flyp.</li><li>Open <b>Resale HQ.exe</b> inside the folder. Allow it on Private networks if Windows asks.</li></ol>
<p style="color:#999">Run the receiver on one computer at a time. Full steps are in README.md.</p></body>`);
}).listen(PORT, '0.0.0.0', () => {
  for (const a of Object.values(os.networkInterfaces()).flat()) {
    if (a && a.family === 'IPv4' && !a.internal) console.log(`Download page: http://${a.address}:${PORT}`);
  }
});
