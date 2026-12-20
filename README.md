# Resale HQ

Photograph an item on your phone → Claude turns the photos upright, writes the listing and researches the price →
you review it on the phone or computer → Claude creates the Depop **draft** in Chrome. It never posts; you do.

## What's in this folder

| Path | What it is |
|---|---|
| `Resale HQ.exe` | **The desktop app.** Starts the receiver and opens the dashboard in its own window. Closing the window keeps it running in the tray (phone stays connected); tray → Quit stops it. |
| `start-receiver.bat` | Alternative to the exe: runs the receiver in a console window and opens the dashboard in the browser. |
| `desktop/` | Source of the desktop app (Electron). Rebuild with `cd desktop && npm.cmd run build`, then copy `dist\Resale HQ.exe` here. |
| `setup.bat` | One-time setup on a new computer (safe to re-run). |
| `server/` | The receiver: phone uploads, the AI runner, and the computer dashboard (`server/public`). |
| `gem/baseline.md` | The listing writer's instructions (the "Gem"). Editable in the dashboard's Instructions tab. |
| `gem/depop-playbook.md` | Steps Claude follows to create a Depop draft in Chrome. |
| `gem/marketplaces/` | Steps Claude follows on each marketplace (eBay, Poshmark, Vinted, Mercari, shared rules, sync). Editable in the Instructions tab. |
| `inbox/` | Your items: `item-NNN/` holds photos, `note.txt`, `draft.json`, `inventory.json`. Deleted items go to `inbox/_deleted`. |
| `app/` | Source of the Android phone app (built with Expo). |
| `CLAUDE.md` | Instructions for Claude Code on any computer: open Claude Code in this folder and ask for help if something breaks. |
| `extension/` | Optional **Flyp Sync** Chrome extension: reports Flyp rows without Claude (free). Load it once per computer (below). |

## Daily use

1. Open **Resale HQ** (desktop or Start menu shortcut, or `Resale HQ.exe` in this folder).
2. Open **Resale HQ** on your phone. The dot at the top should be green.
3. Shoot an item (up to 8 photos, optional note), tap **Next item**. Repeat. Items are saved on the phone and copied
   to every Resale HQ computer on the same Wi-Fi (phone → **Computers** shows which).
4. Review drafts on the phone (**Drafts**) or the dashboard (click an item). **Approve** sends it to Depop drafts.
5. Publish it in Depop yourself, then tap **I published it on Depop → Crosslist** (phone or dashboard). Claude lists
   it on the ticked marketplaces (Poshmark, Vinted, eBay, Mercari) in Chrome.
6. **Sync marketplaces** on the Inventory tab reads your marketplace listings and sales in (also on a timer you set
   under Selling rules). **Mark sold** can also delist it on your other marketplaces. **Share Poshmark closet**
   re-shares your Poshmark listings to keep them near the top of feeds.

The **Live AI** tab shows what Claude is doing, the queue, failures with **Retry**, run cost, and a **Pause** switch.
Each item gets its own Claude run as soon as it's ready (up to 4 at once, 2 of them in Chrome; change it under
**Runs at the same time**).

## Installing or updating

Resale HQ updates itself from GitHub: every build is published as a GitHub release, each computer checks
`releases/latest` on startup (and every 30 minutes) and updates itself, and the phone app checks the same on
start so it always carries the newest package. Needs internet; your items are never touched.

Offline, the phone carries the package instead (it picks it up from any up-to-date computer over Wi-Fi and
keeps it in its **Download/Resale HQ** folder; pick that folder once under phone → Computers → Computer app):

- **Update a computer:** open Resale HQ on it and plug the phone in (unlocked, USB mode **File transfer**). The
  dashboard shows **Update from your phone**. Your items are never touched.
- **New computer:** plug the phone in, open it in File Explorer → Internal shared storage → Download → Resale HQ,
  copy `resale-hq.zip`, unzip it, and follow `HOW-TO-INSTALL.txt` (or the steps below).

## Moving to another computer

1. Copy this whole folder (or unzip the download). `inbox/` can stay empty: the phone fills it on first sync.
2. Install [Node.js](https://nodejs.org) LTS and [Claude Code](https://claude.com/claude-code); run `claude` once and sign in.
3. In Chrome install **Claude in Chrome** and sign in to Depop and your marketplaces (eBay, Poshmark, Vinted, Mercari).
4. Run `setup.bat`, then open `Resale HQ.exe` (right-click → Send to → Desktop for a shortcut).
   Allow it on **Private** networks if Windows Firewall asks, or the phone can't connect.
   `Resale HQ.exe` must stay inside this folder; it finds `server`, `gem` and `inbox` next to itself.
5. On the phone: **Computers** → **Find computers on this Wi-Fi** (or type the address the dashboard's Help tab shows).
6. Optional — Flyp Sync extension: in Chrome open `chrome://extensions`, turn on **Developer mode**, click **Load
   unpacked** and pick this folder's `extension` folder. Stay signed in to Flyp in that Chrome.

Several computers can run at once: the phone keeps them all in sync and gives each item's AI work to one of them.

## The phone app

Installed from an APK built with Expo's cloud build. To rebuild after changes:

```bash
cd app && npx.cmd --yes eas-cli build -p android --profile apk
```

To develop with live reload instead: `cd app && npx.cmd expo start`, then open it in Expo Go.

## Troubleshooting

See the **Help** tab in the dashboard. Short version: red dot → receiver closed, PC asleep, different Wi-Fi, or the
PC's address changed. Failed steps → read the Live AI feed and press Retry.

## Planned

- Price-drop suggestions for stale items, bulk approve, CSV export and backup.
