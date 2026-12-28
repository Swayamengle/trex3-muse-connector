# Cloud Relay Deployment

> **Token rotation warning:** Before exposing any relay on a public URL, **replace any short/local test token** with a strong random secret (32+ bytes). Never commit `.env` or tokens to git.
>
> ```powershell
> node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
> ```

The Node.js relay (`relay/server.js`) stays available for local LAN testing. For permanent free public HTTPS hosting, **Cloudflare Workers** is recommended.

---

## Option 1 (Recommended): Cloudflare Workers Free Tier + SQLite Durable Object

- **Permanently free** (100k requests/day on Workers Free; SQLite-backed Durable Objects included on Free).
- **No sleep / no 30–50s spin-up delay** (unlike Render free tier).
- Uses a single `RelayStore` Durable Object (`idFromName('default')`) so prompts/replies stay consistent across isolates and survive restarts.
- `relay/worker.js` implements the exact same API as `relay/server.js` (`/health`, `/prompt`, `/prompt/next?wait=25`, `/reply`).

### Deploy via `wrangler` CLI

```powershell
cd relay
npx wrangler login
npx wrangler secret put RELAY_TOKEN
npx wrangler deploy
```

Paste your newly generated strong secret when `wrangler secret put RELAY_TOKEN` prompts. `wrangler deploy` prints your permanent `https://trex3-muse-relay.<subdomain>.workers.dev` URL.

### Or deploy via Cloudflare Dashboard (no CLI)

1. Sign in to [Cloudflare Dashboard](https://dash.cloudflare.com) → **Workers & Pages → Create → Worker**.
2. Name it `trex3-muse-relay` and deploy the starter worker.
3. Click **Edit code**, replace contents with `relay/worker.js`, and **Deploy**.
4. Go to **Settings → Bindings** → add a **Durable Object** binding:
   - Variable name: `RELAY_STORE`
   - Class: `RelayStore` (SQLite storage backend)
5. Go to **Settings → Variables and Secrets** → add Secret `RELAY_TOKEN` with your strong random token.
6. Verify:
   ```powershell
   Invoke-RestMethod https://trex3-muse-relay.<subdomain>.workers.dev/health
   ```
   Expected: `{ ok: true }`.

### Connect laptop + watch

1. Update **laptop `.env`**:
   ```text
   RELAY_URL=https://trex3-muse-relay.<subdomain>.workers.dev
   RELAY_TOKEN=<your-strong-secret>
   ```
2. Update **Zepp phone app → Muse Connector → Settings**: `relayUrl` and `relayToken`.
3. Tap **Ping** on the watch → confirm `Relay OK`.

---

## Option 2: Render Free Tier (sleeps when idle)

Render free web services sleep after ~15 minutes of inactivity; the first request after sleep can take ~30–50s.

1. Sign in to [Render](https://render.com) → **New → Blueprint** (uses `relay/render.yaml`) **or** **New → Web Service**:
   - **Root Directory**: `relay`, **Build Command**: *(empty)*, **Start Command**: `node server.js`, **Health Check Path**: `/health`, **Plan**: `Free`.
2. Set `RELAY_TOKEN` (strong rotated secret) and `HOST=0.0.0.0` (`PORT` is injected automatically).
3. Copy your `https://*.onrender.com` URL into laptop `.env` and Zepp app settings.

---

## Option 3: Docker / Cloudflare Quick-Tunnel Fallback

- **Docker**:
  ```powershell
  cd relay
  docker build -t trex3-muse-relay .
  docker run -d -p 8787:8787 -e RELAY_TOKEN="replace-with-strong-secret" trex3-muse-relay
  ```
- **Cloudflare Quick-Tunnel** (temporary HTTPS URL pointing at local `relay/server.js`):
  ```powershell
  cloudflared tunnel --url http://127.0.0.1:8787
  ```
