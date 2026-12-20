// Computer-app updates. Two channels, newest wins; both keep inbox/ (your items) untouched and back up any
// instruction file you edited, then restart the app.
// - GitHub: every build publishes release/resale-hq.zip as a GitHub release (release/build.js). This checks
//   releases/latest on startup and every 30 minutes; a newer release downloads and installs itself (the phone
//   app checks GitHub the same way for the package it carries). Needs the repo public.
// - Phone over USB (offline fallback): every computer serves its package to the phone over Wi-Fi (/sync/package);
//   the phone saves it to Download/Resale HQ. While a phone is plugged in (USB mode "File transfer") that folder
//   is checked every 20 seconds and the dashboard offers "Update from your phone".
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RELEASE = path.join(ROOT, 'release');
const readVersion = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).version || null; } catch { return null; } };
const appVersion = () => readVersion(path.join(ROOT, 'version.json')) || '0';
const packageVersion = () => (fs.existsSync(path.join(RELEASE, 'resale-hq.zip')) ? readVersion(path.join(RELEASE, 'version.json')) : null);
const newer = (a, b) => !!a && String(a).localeCompare(String(b || '0'), 'en', { numeric: true }) > 0;

// GitHub release channel (release/build.js publishes each build as tag v<version> with resale-hq.zip attached).
const REPO = process.env.RESALE_HQ_REPO || 'DrPeppere/resale-hq';
const ghLatest = async () => {
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`,
      { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'resale-hq' } });
    if (!r.ok) return null;
    const v = String((await r.json()).tag_name || '').replace(/^v/, '');
    return v || null;
  } catch { return null; }
};

const WORK = path.join(os.tmpdir(), 'resale-hq-update');

// PowerShell that walks the phone's storage (Windows Shell over MTP) to Download\Resale HQ and copies one file
// out of it into a temp folder. Prints JSON.
const findScript = (want, dest) => `
$ErrorActionPreference = 'SilentlyContinue'
$dest = '${dest.replace(/'/g, "''")}'
New-Item -ItemType Directory -Force $dest | Out-Null
$shell = New-Object -ComObject Shell.Application
foreach ($d in $shell.Namespace(17).Items()) {
  if ($d.IsFileSystem) { continue }
  foreach ($s in $d.GetFolder.Items()) {
    $dl = $s.GetFolder.Items() | Where-Object { $_.Name -eq 'Download' } | Select-Object -First 1
    if (-not $dl) { continue }
    $dir = $dl.GetFolder.Items() | Where-Object { $_.Name -eq 'Resale HQ' } | Select-Object -First 1
    if (-not $dir) { continue }
    $f = $dir.GetFolder.Items() | Where-Object { $_.Name -like '${want}*' } | Select-Object -First 1
    if (-not $f) {
      # an older phone app saved one folder deeper (Download\\Resale HQ\\Resale HQ)
      $inner = $dir.GetFolder.Items() | Where-Object { $_.Name -eq 'Resale HQ' } | Select-Object -First 1
      if ($inner) { $f = $inner.GetFolder.Items() | Where-Object { $_.Name -like '${want}*' } | Select-Object -First 1 }
    }
    if (-not $f) { continue }
    $size = $f.Size
    $shell.Namespace($dest).CopyHere($f, 4 + 16 + 1024)
    $file = Get-ChildItem $dest -File | Where-Object { $_.Name -like '${want}*' } | Select-Object -First 1
    $last = -1; $same = 0
    for ($i = 0; $i -lt 600; $i++) {
      Start-Sleep -Milliseconds 500
      $file = Get-ChildItem $dest -File | Where-Object { $_.Name -like '${want}*' } | Select-Object -First 1
      if ($file -and $file.Length -gt 0 -and $file.Length -eq $last) { $same++ } else { $same = 0 }
      if ($file) { $last = $file.Length }
      if ($same -ge 4 -and ($size -le 0 -or $file.Length -ge $size)) { break }
    }
    @{ device = $d.Name; file = $file.FullName; size = $last } | ConvertTo-Json -Compress
    exit 0
  }
}
'{}'
`;

const runPs = (script, timeoutMs) => new Promise((resolve) => {
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
  let out = '';
  const t = setTimeout(() => ps.kill(), timeoutMs);
  ps.stdout.on('data', (c) => { out += c; });
  ps.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(out.trim().split('\n').pop() || '{}')); } catch { resolve({}); } });
  ps.on('error', () => { clearTimeout(t); resolve({}); });
});

module.exports = function createUpdater({ isBusy }) {
  const state = { usb: null, remote: null, status: '', note: '' }; // usb: phone with a package; remote: { version, newer } from GitHub
  let checking = false;
  let updating = false;

  const checkUsb = async () => {
    if (checking || state.status === 'copying' || state.status === 'installing') return;
    checking = true;
    try {
      const dir = path.join(WORK, 'probe');
      fs.rmSync(dir, { recursive: true, force: true });
      const r = await runPs(findScript('version', dir), 30000);
      const v = r.file ? readVersion(r.file) : null;
      const was = state.usb && state.usb.version;
      state.usb = v ? { device: r.device, version: v, newer: newer(v, appVersion()) } : null;
      if (state.usb && state.usb.newer && was !== v) console.log(`${r.device} is plugged in with Resale HQ ${v} (this computer has ${appVersion()}): update offered on the dashboard`);
    } finally { checking = false; }
  };
  setInterval(() => checkUsb().catch(() => {}), 20000);
  setTimeout(() => checkUsb().catch(() => {}), 5000);

  // On startup and every 30 minutes: if GitHub has a newer build than this computer, install it. Skipped while
  // Claude is working or an update is already running; the next check tries again.
  const checkRemote = async () => {
    if (updating || state.status === 'copying' || state.status === 'installing') return;
    const v = await ghLatest();
    state.remote = v ? { version: v, newer: newer(v, appVersion()) } : null;
    if (state.remote.newer) {
      console.log(`GitHub has Resale HQ ${v} (this computer has ${appVersion()}): updating`);
      await updateFromRemote().catch(() => {});
    }
  };
  setInterval(() => checkRemote().catch(() => {}), 30 * 60 * 1000);
  setTimeout(() => checkRemote().catch(() => {}), 15000);

  // Unpacks a package zip, keeps it so this computer can pass it on to the phone later, then hands over to a
  // small script that swaps the files in once this app has closed, and starts it again. Returns the version.
  const installZip = async (zipFile, from) => {
    state.status = 'copying'; state.note = `Installing Resale HQ from ${from}…`;
    const unpack = path.join(WORK, 'unpacked');
    fs.rmSync(unpack, { recursive: true, force: true });
    fs.mkdirSync(unpack, { recursive: true });
    await new Promise((res, rej) => {
      const t = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-x', '-f', zipFile, '-C', unpack], { windowsHide: true });
      t.on('close', (code) => (code === 0 ? res() : rej(new Error(`unzip failed (${code})`))));
      t.on('error', rej);
    });
    const src = path.join(unpack, 'resale-hq');
    const v = readVersion(path.join(src, 'version.json'));
    if (!v || !fs.existsSync(path.join(src, 'server', 'server.js')) || !fs.existsSync(path.join(src, 'Resale HQ.exe'))) {
      throw new Error(`the ${from} package is incomplete; publish or copy it again and retry`);
    }
    // Keep this package so this computer can pass it on to the phone later.
    fs.mkdirSync(path.join(src, 'release'), { recursive: true });
    fs.copyFileSync(zipFile, path.join(src, 'release', 'resale-hq.zip'));
    fs.copyFileSync(path.join(src, 'version.json'), path.join(src, 'release', 'version.json'));

    const script = path.join(WORK, 'apply-update.ps1');
    fs.writeFileSync(script, `
param([string]$src, [string]$dst, [int]$serverPid, [int]$restart = 1)
Start-Transcript -Path (Join-Path $PSScriptRoot 'apply.log') -Force | Out-Null
"updating $dst from $src"
Start-Sleep -Seconds 2
# Only this install's copy of the app (another folder's copy keeps running).
Get-Process -Name 'Resale HQ' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($dst, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force
Stop-Process -Id $serverPid -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
foreach ($f in Get-ChildItem (Join-Path $src 'gem') -File) {
  $local = Join-Path (Join-Path $dst 'gem') $f.Name
  if ((Test-Path $local) -and ((Get-FileHash $local).Hash -ne (Get-FileHash $f.FullName).Hash)) {
    Copy-Item $local ($local + '.before-update-' + $stamp)
  }
}
robocopy $src $dst /E /XD (Join-Path $src 'inbox') /R:5 /W:2 /NFL /NDL /NJH /NP
"robocopy finished with code $LASTEXITCODE (0-7 = ok)"
if ($restart) { Start-Process (Join-Path $dst 'Resale HQ.exe') }
Stop-Transcript | Out-Null
`);
    state.status = 'installing'; state.note = `Installing ${v}. Resale HQ closes and reopens in a few seconds.`;
    console.log(state.note);
    // Started through Windows (WMI), not as our child: a child process is torn down together with this app, which
    // is exactly what the script has to close first.
    const q = (s) => `"${s}"`;
    const cmd = ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', q(script),
      '-src', q(src), '-dst', q(path.resolve(ROOT)), '-serverPid', String(process.pid), '-restart', process.env.RESALE_UPDATE_NO_RESTART ? '0' : '1'].join(' ');
    const r2 = await runPs(`$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmd.replace(/'/g, "''")}' }; @{ rc = [int]$r.ReturnValue; pid = [int]$r.ProcessId } | ConvertTo-Json -Compress`, 30000);
    if (r2.rc !== 0) throw new Error(`could not start the installer (Windows said ${r2.rc ?? 'nothing'})`);
    return v;
  };

  // Phone channel: copy the package off the plugged-in phone, then install it.
  const updateFromUsb = async () => {
    if (isBusy()) throw new Error('Claude is working on something right now. Pause AI work, wait for it to finish, then update.');
    if (updating) throw new Error('An update is already running');
    if (!state.usb || !state.usb.newer) throw new Error('No newer version on a plugged-in phone');
    updating = true;
    state.status = 'copying'; state.note = `Copying Resale HQ ${state.usb.version} from ${state.usb.device}…`;
    console.log(state.note);
    try {
      const dl = path.join(WORK, 'download');
      fs.rmSync(dl, { recursive: true, force: true });
      const r = await runPs(findScript('resale-hq', dl), 15 * 60 * 1000);
      if (!r.file || !fs.existsSync(r.file)) throw new Error('could not copy the package from the phone (is it unlocked, USB mode File transfer?)');
      return await installZip(r.file, state.usb.device);
    } catch (e) {
      state.status = 'failed'; state.note = e.message;
      console.log(`update from the phone failed: ${e.message}`);
      throw e;
    } finally { updating = false; }
  };

  // GitHub channel: download the newest release (when newer than this install) and install it.
  const updateFromRemote = async () => {
    if (isBusy()) throw new Error('Claude is working on something right now. Pause AI work, wait for it to finish, then update.');
    if (updating) throw new Error('An update is already running');
    updating = true;
    try {
      const v = await ghLatest();
      if (!v) throw new Error(`GitHub (github.com/${REPO}) did not answer`);
      if (!newer(v, appVersion())) throw new Error(`GitHub has ${v}; this computer already has ${appVersion()}`);
      state.status = 'copying'; state.note = `Downloading Resale HQ ${v} from GitHub…`;
      console.log(state.note);
      const dl = path.join(WORK, 'remote');
      fs.rmSync(dl, { recursive: true, force: true });
      fs.mkdirSync(dl, { recursive: true });
      const zip = path.join(dl, 'resale-hq.zip');
      const r = await fetch(`https://github.com/${REPO}/releases/download/v${v}/resale-hq.zip`);
      if (!r.ok) throw new Error(`GitHub said ${r.status} for the package`);
      fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
      return await installZip(zip, 'GitHub');
    } catch (e) {
      state.status = 'failed'; state.note = e.message;
      console.log(`update from GitHub failed: ${e.message}`);
      throw e;
    } finally { updating = false; }
  };

  const info = () => ({ version: appVersion(), package: packageVersion(), usb: state.usb, remote: state.remote, status: state.status, note: state.note });
  return { info, updateFromUsb, updateFromRemote, appVersion, packageVersion, checkUsb, PACKAGE: path.join(RELEASE, 'resale-hq.zip') };
};
