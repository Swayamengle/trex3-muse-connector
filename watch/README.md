# watch

Zepp OS 4.0 mini program (**Muse Connector**) for the **Amazfit T-Rex 3** (API_LEVEL `4.0`, 480×480 round, mic yes, speaker no — replies are text with vibration).

No relay URLs, tokens, or `.env` files are stored in code. Enter `relayUrl` and `relayToken` in the **Zepp phone app → Muse Connector → Settings**.

## Structure

- `app.json` — Zepp OS `v3` manifest targeting Amazfit T-Rex 3 (`deviceSource` `8716544`, `8716545`, `8716547`; `designWidth: 480`, `apiVersion` `4.0`). `appId` is currently the placeholder `1000001` — replace it with a real app ID if `zeus preview` complains.
- `app.js` — Device App entry using `@zeppos/zml/base-app`.
- `page/index.js` — Single round 480×480 screen (`SCROLL_MODE_FREE`):
  - Title (`Muse Connector`) and status line (`Ready`, `Sending`, `Pinging...`).
  - Wrapped transcript / reply text area sized dynamically with `getTextLayout`.
  - **Speak** button: opens the Zepp OS 4.0 system voice keyboard (`createKeyboard` with `inputType.VOICE`).
  - **Type** button: opens the character keyboard (`inputType.CHAR`) as fallback.
  - **Ping** button: calls `method: 'ping'` (`GET {relayUrl}/health`).
  - Sends `this.request({ method: 'prompt', params: { text } }, { timeout: 300000 })`, handles cancel and empty text, keeps screen awake while waiting, and vibrates on reply/error.
- `app-side/index.js` — Side Service (`BaseSideService`) handling:
  - `method: 'ping'` → `GET {relayUrl}/health`.
  - `method: 'prompt'` → reads `relayUrl` and `relayToken` from `settingsStorage` (replies `{ ok: false, error: 'Set relay URL and token in Zepp app settings' }` if missing), `POST /prompt` with `Authorization: Bearer <token>`, then polls `GET /reply?id=<id>` every **3 seconds** up to **150 seconds** until `status === 'done'`. Returns `{ ok: true, reply }` or `{ ok: false, error: <short reason> }`. Never logs `relayToken`.
- `app-side/relay-client.js` — Testable relay HTTP client and URL/config validator matching `relay/server.js`.
- `setting/index.js` — Zepp phone Settings App (`AppSettingsPage`) with `TextInput` fields bound to `settingsStorage` keys `relayUrl` and `relayToken`, plus a note that the token stays on the phone.
- `utils/constants.js` — Shared settings keys, method names, and timing constants.
- `assets/t-rex-3/icon.png` — 124×124 app icon (generated locally).
- `test/relay-client.test.js` — Node.js built-in test suite verifying `relay-client.js` against `relay/server.js` plus manifest and error-handling checks.

## Set relay URL and token in Zepp app settings

1. Install **Muse Connector** on your T-Rex 3 (steps below).
2. In the Zepp phone app, open **Muse Connector → Settings**.
3. Enter:
   - **Relay URL** (`relayUrl`): base URL of your relay (e.g. `https://your-relay.example.com`).
   - **Relay Token** (`relayToken`): the same secret set as `RELAY_TOKEN` on the relay.
4. On the watch, tap **Ping** to confirm connectivity, then **Type** or **Speak**.

The token stays inside Zepp app storage on your phone and is never committed or hardcoded in the watch app. Keep Bluetooth connected; the phone can stay locked.

## Build (requires Node.js 22+)

`@zeppos/zeus-cli@1.10.3` requires **Node.js >= 22.0.0** (on Node 20.x it fails with `ERR_REQUIRE_ESM` on `ora`).

This repo does not install Node globally. A portable **Node.js v22.24.0** is placed in `watch/.node22/` (gitignored via `watch/.gitignore`). Run the local Zeus CLI build from `watch/` with:

```powershell
cd watch
.\.node22\node-v22.24.0-win-x64\node.exe .\node_modules\@zeppos\zeus-cli\bin\main.js build
```

If setting up on a fresh machine without `watch/.node22/`, either use Node.js 22+ on `PATH` (`npx zeus build`) or extract the official Node 22 Windows zip into `watch/.node22/`.

## Install via `zeus preview` QR

1. In the Zepp mobile app, enable **Developer Mode**: go to the **Device** page (or Profile → your device), scroll to the bottom, and enable **Developer Mode** (if hidden, tap the Zepp icon 7 times under Profile → Settings → About first).
2. Inside `watch/` (using local Node 22+):
   ```powershell
   cd watch
   npm install
   .\.node22\node-v22.24.0-win-x64\node.exe .\node_modules\@zeppos\zeus-cli\bin\main.js login
   .\.node22\node-v22.24.0-win-x64\node.exe .\node_modules\@zeppos\zeus-cli\bin\main.js preview
   ```
3. Scan the QR code from the Zepp app's Developer Mode menu to install **Muse Connector** on your T-Rex 3.

## Local tests

```powershell
cd watch
npm test
```

## Current build status

- Portable Node used: **`v22.24.0`** (`watch/.node22/node-v22.24.0-win-x64/node.exe`, gitignored).
- Local Zeus CLI (`@zeppos/zeus-cli@1.10.3`, `zpm v3.5.0`) build: **succeeded** (`exit 0`, zero errors):
  - `[ROLLUP] Bundled 4 JS files in 540ms`
  - `[PNG2TGA] 1 files, 51ms, done!` (`icon.png` exact target size match)
  - `[QJSC] 2 files, 128ms, done!`
  - Output: `watch/dist/1000001-Muse_Connector-0.1.0-20261228195205.zab` (`89,285` bytes, gitignored).
- `npm test`: **6/6 passed** (unit + real `relay/server.js` round trip + manifest check).
- ESM syntax checks (`node --input-type=module --check`): **all 6 source files passed**.
- Note: `zeus login` / `zeus preview` and live on-device T-Rex 3 testing require your Zepp developer account and physical watch.
