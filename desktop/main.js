// Resale HQ desktop app: starts the receiver (server/server.js) and shows the dashboard in its own window.
// Closing the window keeps the receiver running in the tray so the phone stays connected; Quit in the tray stops it.
//
// The app finds the project folder (server/, gem/, inbox/) next to itself: the portable exe is meant to sit in the
// resale-hq folder, and when run from source it is the folder above desktop/.
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = 8790;
const URL = `http://localhost:${PORT}`;
const ROOT = process.env.PORTABLE_EXECUTABLE_DIR || path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server', 'server.js');
const ICON = path.join(__dirname, 'icon.png');

let win = null;
let tray = null;
let server = null; // the receiver process, when this app started it
let quitting = false;
const logLines = [];

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => showWindow());

const ping = () => new Promise((resolve) => {
  const req = http.get(`${URL}/status`, { timeout: 1500 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('error', () => resolve(false));
  req.on('timeout', () => { req.destroy(); resolve(false); });
});

// Uses Electron's own Node to run the receiver, so the laptop doesn't need a separate Node just to run it.
function startServer() {
  server = spawn(process.execPath, [SERVER], {
    cwd: path.dirname(SERVER),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
  });
  const keep = (c) => { for (const l of String(c).split('\n')) if (l.trim()) logLines.push(l); logLines.splice(0, logLines.length - 200); };
  server.stdout.on('data', keep);
  server.stderr.on('data', keep);
  server.on('exit', (code) => {
    server = null;
    if (quitting) return;
    keep(`receiver stopped (exit code ${code})`);
    // A crash shouldn't leave the phone disconnected: restart after a short pause.
    setTimeout(() => { if (!quitting) startServer(); }, 3000);
    updateTray();
  });
}

async function ensureServer() {
  if (await ping()) return; // already running (for example start-receiver.bat): just show it
  if (!fs.existsSync(SERVER)) {
    dialog.showErrorBox('Resale HQ', `Can't find the receiver at\n${SERVER}\n\nPut "Resale HQ.exe" inside the resale-hq folder (next to server, gem and inbox).`);
    app.quit();
    return;
  }
  if (!fs.existsSync(path.join(ROOT, 'server', 'node_modules', 'sharp'))) {
    dialog.showErrorBox('Resale HQ', 'First run on this computer: run setup.bat in the resale-hq folder, then open Resale HQ again.');
    shell.openPath(ROOT);
    app.quit();
    return;
  }
  startServer();
  for (let i = 0; i < 40 && !(await ping()); i++) await new Promise((r) => setTimeout(r, 250));
}

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 820, minHeight: 560,
    title: 'Resale HQ', icon: ICON, backgroundColor: '#0f0f10', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadURL(URL);
  // Links (pricing sources, help pages) open in the normal browser, not inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(URL)) { e.preventDefault(); shell.openExternal(url); } });
  win.webContents.on('did-fail-load', () => setTimeout(() => win && win.loadURL(URL), 1500));
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!app.hintedTray) {
      app.hintedTray = true;
      tray.displayBalloon?.({ title: 'Resale HQ is still running', content: 'The phone stays connected. Right-click the tray icon and choose Quit to stop it.' });
    }
  });
}

function updateTray() {
  if (!tray) return;
  const startup = app.getLoginItemSettings().openAtLogin;
  tray.setToolTip(server || !quitting ? 'Resale HQ — receiver running' : 'Resale HQ');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Resale HQ', click: showWindow },
    { label: 'Open in browser', click: () => shell.openExternal(URL) },
    { label: 'Open project folder', click: () => shell.openPath(ROOT) },
    { label: 'Show receiver log', click: () => dialog.showMessageBox({ title: 'Receiver log', message: 'Last receiver lines', detail: logLines.slice(-40).join('\n') || '(started outside this app, see its own window)' }) },
    { type: 'separator' },
    {
      label: 'Start with Windows', type: 'checkbox', checked: startup,
      click: (m) => { app.setLoginItemSettings({ openAtLogin: m.checked, path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--hidden'] }); updateTray(); },
    },
    { type: 'separator' },
    { label: 'Quit (stops the receiver)', click: () => { quitting = true; app.quit(); } },
  ]));
}

app.whenReady().then(async () => {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.on('click', showWindow);
  updateTray();
  await ensureServer();
  if (!process.argv.includes('--hidden')) showWindow();
});

app.on('window-all-closed', (e) => e.preventDefault?.()); // stay in the tray
app.on('before-quit', () => { quitting = true; if (server) server.kill(); });
