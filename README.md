# trex3-muse-connector

Speak into an **Amazfit T-Rex 3** smartwatch and get **Muse** replies back as text — with touch & physical-button approvals, automatic switching to Muse Main chat, a native Windows desktop/tray app with QR pairing, and a permanently free Cloudflare Workers relay.

> **Honest platform note:** Zepp OS requires a small **Watch App + Side Service** installed inside the Zepp phone app on your mobile device. There is no way to run purely from the Windows exe without the Zepp watch mini program.

## Architecture

```text
T-Rex 3 watch (Speak/Type/Ping + Approve/Deny)
  ── Bluetooth ──▶ Zepp Side Service (phone can stay locked)
  ── HTTPS ──▶ Cloudflare Workers Relay (free tier + SQLite Durable Object)
  ── long-poll ──▶ MuseConnector.exe + connector.py (Windows PC)
  ── UI Automation ──▶ Muse Windows app (Main chat)
```

- **`laptop/app/`** — Native C# WinForms desktop & tray app (`MuseConnector.exe`, ~44 KB, built with Windows' built-in .NET Framework `csc.exe`, zero external installs). Includes:
  - Status dashboard (Muse app, Connector, Cloud Relay, Last Reply)
  - Start/Stop button, **Auto-start/stop with Muse app** toggle (replaces `MuseWatcher.exe`), **Start at Windows logon** toggle (detached Scheduled Task)
  - Local **QR Pairing** generator (pure C# QR encoder, zero external APIs)
  - Settings with **DPAPI-encrypted** token storage at `%LOCALAPPDATA%\MuseConnector\settings.json` (auto-migrates `../.env` on first run)
  - Test buttons (**Ping Relay**, **Paste Test**, **Approval Test**) and live **Logs** view
- **`laptop/connector.py`** — Windows UI Automation engine (`pywinauto` + `pyperclip` in `laptop/.venv`). Prefixes watch prompts with `Smartwatch: `, auto-switches to Main chat (including unread badge labels), verifies load/paste/submission/new-reply, relays `Allow for this task` / `Deny` approval cards (never clicks `Always allow`), and switches back to the previous side chat.
- **`relay/`** — Dual relay implementation (identical API):
  - `worker.js` + `wrangler.toml`: permanently free Cloudflare Workers + SQLite Durable Object (no sleep/cold-start spin-down).
  - `server.js`: local Node.js built-ins-only relay for LAN testing (`Dockerfile` and `render.yaml` also included).
  - Endpoints: `GET /health`, `POST /prompt`, `GET /prompt/next?wait=25`, `POST /reply`, `GET /reply?id=`, `POST /approval`, `POST /decision`, `GET /decision?id=`, `POST /pair/create`, `GET /pair?code=`, `POST /pair/claim`.
- **`watch/`** — Zepp OS 4.0 mini program (`Muse Connector`, 480×480 round AMOLED):
  - Fixed header + status line + compact bottom buttons (`Speak`, `Type`, `Ping` / `Approve`, `Deny`).
  - Scrollable `VIEW_CONTAINER` conversation area (`You` + `Muse`) with adaptive polling (`500ms` → `1000ms` → `2000ms`).
  - Physical button approvals via `@zos/interaction`: top-right `KEY_SELECT` = **Approve**, `KEY_BACK` = **Deny** (voice approve is disabled).
  - Zepp Settings page with **Quick Pair (QR code / one-paste link)** + manual URL/token fallback.
- **`docs/`** — Architecture (`ARCHITECTURE.md`), build plan (`BUILD-PLAN.md`), and free cloud deployment guide (`CLOUD-DEPLOY.md`).

## Quick Setup for a New User

> **Multi-user note:** Today each relay uses a single `RELAY_TOKEN`. To share with another person, they should deploy their own free Cloudflare Worker (~2 minutes, see [docs/CLOUD-DEPLOY.md](docs/CLOUD-DEPLOY.md)) so their prompts and token remain completely private.

### 1. Deploy your free relay
Follow [docs/CLOUD-DEPLOY.md](docs/CLOUD-DEPLOY.md) to deploy `relay/worker.js` to your own free `*.workers.dev` URL and set a strong `RELAY_TOKEN` secret.

### 2. Build & run the Windows app (`MuseConnector.exe`)
```powershell
powershell -ExecutionPolicy Bypass -File laptop\app\build.ps1
Start-Process laptop\app\MuseConnector.exe
```
*(Or package a shareable zip with `powershell -ExecutionPolicy Bypass -File laptop\app\package-release.ps1` — outputs `laptop/app/dist/MuseConnector-win-x64.zip`. Pass `-IncludeEmbedPython` to bundle embeddable Python 3.11.)*

Open **Settings** in `MuseConnector.exe`, enter your Relay URL and Relay Token, and click **Save Settings**.

### 3. Install the watch app
See [watch/README.md](watch/README.md) for installing **Muse Connector** on your Amazfit T-Rex 3 using Developer Mode and `zeus preview`.

### 4. Pair your phone with QR
1. In `MuseConnector.exe`, open the **Pair Phone (QR)** tab and click **Generate New QR**.
2. Scan the QR code with your phone camera — it opens a clean pairing page showing your **one-time 5-minute code** and a **Copy Pairing Link** button.
3. Open the **Zepp** app on your phone → **Muse Connector → Settings**.
4. Paste the link into **Pairing Link or Code** and tap **Pair**. *(Mobile browsers cannot write directly into Zepp app storage, so this single paste is required.)*
5. On your T-Rex 3, tap **Ping** → confirm **`Relay OK`**, then tap **Speak**!

## Uninstall Autostart

In `MuseConnector.exe`, uncheck **Start at Windows logon** — or run:

```powershell
Unregister-ScheduledTask -TaskName 'Trex3MuseConnector' -Confirm:$false -ErrorAction SilentlyContinue
Get-Process -Name 'MuseConnector' -ErrorAction SilentlyContinue | Stop-Process -Force
```

Your encrypted settings live at `%LOCALAPPDATA%\MuseConnector\settings.json`. Delete that folder to completely remove stored credentials.

## Privacy & Security

- **Never commit** `.env`, tokens, `*.log`, `*.exe`, `laptop/muse_inspect.txt`, or `laptop/app/dist/`.
- Laptop tokens are encrypted at rest with Windows **DPAPI** (`CurrentUser` scope).
- Pairing codes are random 8-character strings, **one-time use**, **expire in 5 minutes**, and **rate-limited**. The `/pair` web page never embeds your token in the URL or HTML.
- Approval cards on the watch strictly match allow-once labels (`Allow for this task`, `Allow once`, `Approve`, `Allow`) and **never** click `Always allow` / remember options. Voice cannot approve requests.
