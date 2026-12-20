// Builds release/resale-hq.zip: the computer app as one download, with a new version number, then publishes it
// as a GitHub release (tag v<version>) that every install and the phone app update themselves from.
//   node release/build.js
// The version (YYYY.MM.DD.HHMM) is written to version.json in this folder's parent (the running install) and to
// release/version.json (the package). Computers check GitHub releases/latest on startup; the phone checks it on
// app start and carries the package (also from any computer on Wi-Fi), so a computer with no internet can still
// install or update from the phone over USB.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const now = new Date();
const p2 = (n) => String(n).padStart(2, '0');
const version = `${now.getFullYear()}.${p2(now.getMonth() + 1)}.${p2(now.getDate())}.${p2(now.getHours())}${p2(now.getMinutes())}`;
const info = { version, built: now.toISOString() };

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'resale-hq-release-'));
const out = path.join(stage, 'resale-hq');
fs.mkdirSync(path.join(out, 'inbox'), { recursive: true });

const SKIP = new Set(['node_modules', '.expo', 'dist', '.thumbs']);
const copyDir = (from, to, keepModules = false) => {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory() && SKIP.has(e.name) && !(keepModules && e.name === 'node_modules')) continue;
    if (e.name.endsWith('.tmp') || e.name.endsWith('.bak')) continue;
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b, keepModules);
    else fs.copyFileSync(a, b);
  }
};

for (const f of ['Resale HQ.exe', 'README.md', 'CLAUDE.md', 'setup.bat', 'start-receiver.bat']) {
  fs.copyFileSync(path.join(ROOT, f), path.join(out, f));
}
copyDir(path.join(ROOT, 'app'), path.join(out, 'app'));
copyDir(path.join(ROOT, 'desktop'), path.join(out, 'desktop'));
copyDir(path.join(ROOT, 'gem'), path.join(out, 'gem'));
copyDir(path.join(ROOT, 'extension'), path.join(out, 'extension'));
copyDir(path.join(ROOT, 'server'), path.join(out, 'server'), true); // ships its node_modules (sharp, exceljs)
fs.writeFileSync(path.join(out, 'version.json'), JSON.stringify(info, null, 2));
fs.writeFileSync(path.join(out, 'HOW-TO-INSTALL.txt'), [
  `Resale HQ ${version}`,
  '',
  'NEW COMPUTER',
  '1. Unzip resale-hq.zip somewhere you keep programs (for example Documents\\resale-hq).',
  '2. Install Node.js LTS (nodejs.org) and Claude Code (claude.com/claude-code); run "claude" once and sign in.',
  '3. In Chrome: install Claude in Chrome, sign in to Depop and your marketplaces (eBay, Poshmark, Vinted, Mercari).',
  '   Optional: load the extension folder (chrome://extensions, Developer mode, Load unpacked) for free Flyp rows.',
  '4. Double-click setup.bat, then open "Resale HQ.exe". Allow it on Private networks if Windows asks.',
  '5. On the phone: Computers > Find computers on this Wi-Fi. Your items copy over by themselves.',
  '',
  'UPDATING',
  'Resale HQ checks GitHub on startup and updates itself when a newer build is published (needs internet; your',
  'items in inbox are never touched). Offline, plug the phone in (USB mode: File transfer) while Resale HQ is',
  'open: it notices the newer version the phone carries and shows "Update from your phone" on the dashboard.',
  '',
  'If anything goes wrong, open Claude Code in the resale-hq folder and ask; CLAUDE.md explains the app to it.',
  '',
].join('\r\n'));

const zip = path.join(__dirname, 'resale-hq.zip');
const tmpZip = path.join(__dirname, 'resale-hq.tmp.zip');
fs.rmSync(tmpZip, { force: true });
// Windows' own tar (Git Bash's tar can't write zips), told explicitly to make a zip.
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
execFileSync(TAR, ['--format', 'zip', '-c', '-f', tmpZip, 'resale-hq'], { cwd: stage, stdio: 'inherit' });
fs.renameSync(tmpZip, zip);
fs.writeFileSync(path.join(__dirname, 'version.json'), JSON.stringify(info, null, 2));
fs.writeFileSync(path.join(ROOT, 'version.json'), JSON.stringify(info, null, 2));
fs.rmSync(stage, { recursive: true, force: true });
console.log(`built ${zip} (${(fs.statSync(zip).size / 1048576).toFixed(1)} MB), version ${version}`);

// Publish as a GitHub release (tag v<version>, asset resale-hq.zip): every install and the phone app check
// releases/latest and update themselves from it. Needs GitHub CLI (gh) signed in; a failed publish leaves the
// zip built so it can be re-published with "gh release create v<version> release/resale-hq.zip".
try {
  execFileSync('gh', ['release', 'create', `v${version}`, zip,
    '--title', `Resale HQ ${version}`,
    '--notes', `Resale HQ ${version}. Unzip and read HOW-TO-INSTALL.txt inside.`,
    '--target', 'main'], { stdio: 'inherit' });
  console.log(`published GitHub release v${version}`);
} catch (e) {
  console.log(`built but not published to GitHub: ${e.message}`);
}
