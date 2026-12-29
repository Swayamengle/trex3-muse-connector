/**
 * Cloudflare Worker relay with a single SQLite-backed Durable Object (free tier).
 *
 * Secret required: RELAY_TOKEN (set via `wrangler secret put RELAY_TOKEN` or Dashboard).
 * API matches relay/server.js:
 *   - GET  /health               (public) -> 200 { ok: true }
 *   - POST /prompt               (Bearer) -> 201 { id, status: "received" }
 *   - GET  /prompt/next?wait=25  (Bearer) -> 200 { id, text } or 204
 *   - POST /reply                (Bearer) -> 200 { id, status: "done" }
 *   - GET  /reply?id=...         (Bearer) -> 200 { id, status, reply }
 */

const MAX_BODY_BYTES = 64 * 1024;
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_LONG_POLL_SECONDS = 25;
const PAIR_TTL_MS = 5 * 60 * 1000;
const PAIR_CREATE_LIMIT = 10;
const PAIR_CLAIM_LIMIT = 20;
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizePairCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generatePairCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function renderPairPage(code) {
  const safeCode = code.replace(/[^A-Z0-9-]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Muse Connector Pairing</title>
<style>
  body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#f8fafc;margin:0;padding:24px;display:flex;justify-content:center}
  .card{max-width:420px;width:100%;background:#1e293b;border-radius:16px;padding:24px;box-shadow:0 10px 30px rgba(0,0,0,.4)}
  h1{margin:0 0 6px;font-size:22px;color:#4fd1c5}
  .sub{margin:0 0 20px;color:#94a3b8;font-size:14px}
  .code{font-family:ui-monospace,Consolas,monospace;font-size:32px;letter-spacing:3px;text-align:center;background:#0f172a;border:1px solid #334155;border-radius:12px;padding:16px;margin-bottom:14px;color:#ffffff;user-select:all}
  button{width:100%;padding:14px;border:0;border-radius:10px;background:#0f766e;color:#fff;font-size:16px;font-weight:600;cursor:pointer;margin-bottom:10px}
  button:active{background:#14b8a6}
  button.secondary{background:#334155;color:#e2e8f0;font-size:14px;padding:11px;font-weight:500}
  button:disabled{opacity:.65;cursor:default}
  .status{min-height:20px;margin:6px 0 10px;font-size:13px;font-weight:600;color:#38bdf8;text-align:center}
  .status.ok{color:#4ade80}
  .status.err{color:#f87171}
  ol{margin:16px 0 12px;padding-left:20px;line-height:1.6;color:#cbd5e1;font-size:14px}
  .note{font-size:12px;color:#94a3b8;border-top:1px solid #334155;padding-top:12px;margin-top:12px}
</style>
</head>
<body>
<div class="card">
  <h1>Muse Connector</h1>
  <p class="sub">Pair your Amazfit T-Rex 3 watch with your laptop.</p>
  <div class="code" id="c">${safeCode || 'NO CODE'}</div>
  <button id="confirmBtn" type="button">Confirm This Phone</button>
  <div class="status" id="st"></div>
  <button id="copyBtn" class="secondary" type="button">Copy Pairing Link (fallback)</button>
  <ol>
    <li>Tap <strong>Confirm This Phone</strong> above.</li>
    <li>On your laptop, tap <strong>Send config</strong> in Muse Connector.</li>
    <li>Open <strong>Zepp &rarr; Muse Connector &rarr; Settings</strong> and tap <strong>Auto-fill</strong>.</li>
  </ol>
  <p class="note">One-time pairing (expires in 5 minutes). Your laptop must confirm before config is released.</p>
</div>
<script>
const code = ${JSON.stringify(safeCode)};
const confirmBtn = document.getElementById('confirmBtn');
const copyBtn = document.getElementById('copyBtn');
const st = document.getElementById('st');
confirmBtn.onclick = async function(){
  if (!code) { st.className = 'status err'; st.textContent = 'Missing pairing code.'; return; }
  confirmBtn.disabled = true;
  st.className = 'status';
  st.textContent = 'Confirming...';
  try {
    const r = await fetch('/pair/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok) {
      st.className = 'status ok';
      st.textContent = 'Confirmed! Tap Send config on your laptop, then Auto-fill in Zepp.';
      confirmBtn.textContent = 'Phone Confirmed';
    } else {
      st.className = 'status err';
      st.textContent = d.error || ('Failed (HTTP ' + r.status + ')');
      confirmBtn.disabled = false;
    }
  } catch (e) {
    st.className = 'status err';
    st.textContent = 'Network error. Try again.';
    confirmBtn.disabled = false;
  }
};
copyBtn.onclick = async function(){
  const txt = location.href;
  try { await navigator.clipboard.writeText(txt); this.textContent = 'Copied!'; }
  catch { this.textContent = 'Long-press code above to copy'; }
};
</script>
</body>
</html>`;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function emptyResponse(status = 204) {
  return new Response(null, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function sha256Bytes(value) {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return new Uint8Array(digest);
}

function timingSafeEqualBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function isAuthorized(request, expectedToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) {
    return false;
  }
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) {
    return false;
  }
  const provided = auth.slice(7);
  if (!provided) {
    return false;
  }
  const [a, b] = await Promise.all([sha256Bytes(provided), sha256Bytes(expectedToken)]);
  return timingSafeEqualBytes(a, b);
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers.get('Content-Length') || '0');
  if (contentLength > MAX_BODY_BYTES) {
    return { error: jsonResponse({ error: 'Request body exceeds 64KB limit' }, 413) };
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return { error: jsonResponse({ error: 'Request body exceeds 64KB limit' }, 413) };
  }
  if (!raw) {
    return { data: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: jsonResponse({ error: 'Request body must be a JSON object' }, 400) };
    }
    return { data: parsed };
  } catch {
    return { error: jsonResponse({ error: 'Invalid JSON body' }, 400) };
  }
}

function parseWaitSeconds(raw) {
  if (raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, MAX_LONG_POLL_SECONDS);
}

export class RelayStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.jobs = new Map();
    this.pairCodes = new Map();
    this.rateBuckets = new Map();
    this.waiters = [];
    this.loaded = false;
  }

  checkRateLimit(bucket, limit, windowMs = PAIR_TTL_MS) {
    const now = Date.now();
    const list = (this.rateBuckets.get(bucket) || []).filter((ts) => now - ts < windowMs);
    if (list.length >= limit) {
      this.rateBuckets.set(bucket, list);
      return false;
    }
    list.push(now);
    this.rateBuckets.set(bucket, list);
    return true;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const [savedJobs, savedPairs] = await Promise.all([
      this.ctx.storage.get('jobs'),
      this.ctx.storage.get('pairCodes'),
    ]);
    if (savedJobs && typeof savedJobs === 'object') {
      for (const [id, job] of Object.entries(savedJobs)) {
        this.jobs.set(id, job);
      }
    }
    if (savedPairs && typeof savedPairs === 'object') {
      for (const [key, entry] of Object.entries(savedPairs)) {
        this.pairCodes.set(key, entry);
      }
    }
    this.loaded = true;
    await this.pruneExpired();
  }

  async persist() {
    await this.ctx.storage.put({
      jobs: Object.fromEntries(this.jobs),
      pairCodes: Object.fromEntries(this.pairCodes),
    });
  }

  async pruneExpired() {
    const now = Date.now();
    let changed = false;
    for (const [id, job] of this.jobs) {
      if (now - job.createdAt >= JOB_TTL_MS) {
        this.jobs.delete(id);
        changed = true;
      }
    }
    for (const [key, entry] of this.pairCodes) {
      if (now >= entry.expiresAt) {
        this.pairCodes.delete(key);
        changed = true;
      }
    }
    if (changed) {
      await this.persist();
    }
  }

  claimNextJob() {
    for (const job of this.jobs.values()) {
      if (job.status === 'received' || job.status === 'pending') {
        job.status = 'working';
        return job;
      }
    }
    return null;
  }

  notifyWaiters() {
    while (this.waiters.length > 0) {
      const job = this.claimNextJob();
      if (!job) break;
      const resolve = this.waiters.shift();
      resolve(job);
    }
  }

  async fetch(request) {
    await this.ensureLoaded();
    await this.pruneExpired();

    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method || 'GET';

    if (method === 'POST' && pathname === '/pair/create') {
      if (!this.checkRateLimit('pair_create', PAIR_CREATE_LIMIT)) {
        return jsonResponse({ error: 'Too many pairing codes created. Wait a few minutes.' }, 429);
      }
      const code = generatePairCode();
      const key = normalizePairCode(code);
      const relayUrl = url.origin;
      const expiresAt = Date.now() + PAIR_TTL_MS;
      this.pairCodes.set(key, {
        code,
        relayUrl,
        token: this.env.RELAY_TOKEN,
        expiresAt,
        used: false,
        phoneConfirmed: false,
        exeApproved: false,
        createdAt: Date.now(),
        approvedAt: 0,
      });
      await this.persist();
      return jsonResponse({
        code,
        expiresAt,
        pairUrl: `${relayUrl}/pair?code=${encodeURIComponent(code)}`,
      }, 201);
    }

    if (method === 'POST' && pathname === '/pair/confirm') {
      if (!this.checkRateLimit('pair_confirm', PAIR_CLAIM_LIMIT)) {
        return jsonResponse({ error: 'Too many pairing confirmations. Try again shortly.' }, 429);
      }
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      const key = normalizePairCode(parsed.data.code);
      if (!key) {
        return jsonResponse({ error: 'Field "code" is required' }, 400);
      }
      const entry = this.pairCodes.get(key);
      if (!entry) {
        return jsonResponse({ error: 'Pairing code not found or expired' }, 404);
      }
      if (Date.now() >= entry.expiresAt) {
        this.pairCodes.delete(key);
        await this.persist();
        return jsonResponse({ error: 'Pairing code expired' }, 410);
      }
      if (entry.used) {
        return jsonResponse({ error: 'Pairing code already used' }, 410);
      }
      entry.phoneConfirmed = true;
      await this.persist();
      return jsonResponse({ ok: true, code: entry.code, phoneConfirmed: true }, 200);
    }

    if (method === 'GET' && pathname === '/pair/status') {
      const key = normalizePairCode(url.searchParams.get('code') || '');
      if (!key) {
        return jsonResponse({ error: 'Query parameter "code" is required' }, 400);
      }
      const entry = this.pairCodes.get(key);
      if (!entry) {
        return jsonResponse({ error: 'Pairing code not found or expired' }, 404);
      }
      return jsonResponse({
        code: entry.code,
        expiresAt: entry.expiresAt,
        phoneConfirmed: Boolean(entry.phoneConfirmed),
        exeApproved: Boolean(entry.exeApproved),
        used: Boolean(entry.used),
      }, 200);
    }

    if (method === 'POST' && pathname === '/pair/approve') {
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      const key = normalizePairCode(parsed.data.code);
      if (!key) {
        return jsonResponse({ error: 'Field "code" is required' }, 400);
      }
      const entry = this.pairCodes.get(key);
      if (!entry) {
        return jsonResponse({ error: 'Pairing code not found or expired' }, 404);
      }
      if (Date.now() >= entry.expiresAt) {
        this.pairCodes.delete(key);
        await this.persist();
        return jsonResponse({ error: 'Pairing code expired' }, 410);
      }
      if (entry.used) {
        return jsonResponse({ error: 'Pairing code already used' }, 410);
      }
      if (!entry.phoneConfirmed) {
        return jsonResponse({ error: 'Phone has not confirmed yet' }, 409);
      }
      entry.exeApproved = true;
      entry.approvedAt = Date.now();
      await this.persist();
      return jsonResponse({ ok: true, code: entry.code, exeApproved: true }, 200);
    }

    if (method === 'POST' && pathname === '/pair/autofill') {
      if (!this.checkRateLimit('pair_autofill', PAIR_CLAIM_LIMIT)) {
        return jsonResponse({ error: 'Too many auto-fill attempts. Try again shortly.' }, 429);
      }
      const now = Date.now();
      let candidate = null;
      for (const entry of this.pairCodes.values()) {
        if (now >= entry.expiresAt) continue;
        if (entry.used || !entry.phoneConfirmed || !entry.exeApproved) continue;
        if (!candidate || (entry.approvedAt || 0) >= (candidate.approvedAt || 0)) {
          candidate = entry;
        }
      }
      if (!candidate) {
        return jsonResponse({ error: 'No approved pairing waiting. Confirm on phone and tap Send config on laptop.' }, 404);
      }
      candidate.used = true;
      await this.persist();
      return jsonResponse({ relayUrl: candidate.relayUrl, token: candidate.token, code: candidate.code }, 200);
    }

    if (method === 'POST' && pathname === '/pair/claim') {
      if (!this.checkRateLimit('pair_claim', PAIR_CLAIM_LIMIT)) {
        return jsonResponse({ error: 'Too many pairing attempts. Try again shortly.' }, 429);
      }
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      const key = normalizePairCode(parsed.data.code);
      if (!key) {
        return jsonResponse({ error: 'Field "code" is required' }, 400);
      }
      const entry = this.pairCodes.get(key);
      if (!entry) {
        return jsonResponse({ error: 'Pairing code not found or expired' }, 404);
      }
      if (Date.now() >= entry.expiresAt) {
        this.pairCodes.delete(key);
        await this.persist();
        return jsonResponse({ error: 'Pairing code expired' }, 410);
      }
      if (entry.used) {
        return jsonResponse({ error: 'Pairing code already used' }, 410);
      }
      entry.used = true;
      await this.persist();
      return jsonResponse({ relayUrl: entry.relayUrl, token: entry.token }, 200);
    }

    if (method === 'POST' && pathname === '/prompt') {
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      const text = parsed.data.text;
      if (typeof text !== 'string' || text.trim().length === 0) {
        return jsonResponse({ error: 'Field "text" must be a non-empty string' }, 400);
      }
      const id = crypto.randomUUID();
      this.jobs.set(id, {
        id,
        text,
        status: 'received',
        reply: null,
        approval: null,
        decision: null,
        createdAt: Date.now(),
      });
      this.notifyWaiters();
      await this.persist();
      return jsonResponse({ id, status: 'received' }, 201);
    }

    if (method === 'GET' && pathname === '/prompt/next') {
      const immediate = this.claimNextJob();
      if (immediate) {
        await this.persist();
        return jsonResponse({ id: immediate.id, text: immediate.text }, 200);
      }

      const waitSeconds = parseWaitSeconds(url.searchParams.get('wait'));
      if (waitSeconds <= 0) {
        return emptyResponse(204);
      }

      const job = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          const idx = this.waiters.indexOf(onJob);
          if (idx !== -1) this.waiters.splice(idx, 1);
          resolve(null);
        }, Math.round(waitSeconds * 1000));

        const onJob = (nextJob) => {
          clearTimeout(timer);
          resolve(nextJob);
        };
        this.waiters.push(onJob);
      });

      if (!job) {
        return emptyResponse(204);
      }
      await this.persist();
      return jsonResponse({ id: job.id, text: job.text }, 200);
    }

    if (method === 'POST' && pathname === '/reply') {
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      const { id, text } = parsed.data;
      if (typeof id !== 'string' || !id) {
        return jsonResponse({ error: 'Field "id" must be a non-empty string' }, 400);
      }
      if (typeof text !== 'string') {
        return jsonResponse({ error: 'Field "text" must be a string' }, 400);
      }
      const job = this.jobs.get(id);
      if (!job) {
        return jsonResponse({ error: 'Job not found' }, 404);
      }
      job.reply = text;
      job.status = 'done';
      await this.persist();
      return jsonResponse({ id: job.id, status: job.status }, 200);
    }

    if (method === 'POST' && pathname === '/approval') {
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      const { id, text, options, cardHash } = parsed.data;
      if (typeof id !== 'string' || !id) {
        return jsonResponse({ error: 'Field "id" must be a non-empty string' }, 400);
      }
      if (typeof text !== 'string' || text.trim().length === 0) {
        return jsonResponse({ error: 'Field "text" must be a non-empty string' }, 400);
      }
      const job = this.jobs.get(id);
      if (!job) {
        return jsonResponse({ error: 'Job not found' }, 404);
      }
      const cleanOptions = Array.isArray(options)
        ? options.filter((o) => typeof o === 'string' && o.trim())
        : ['approve', 'deny'];
      job.approval = {
        text: text.trim(),
        options: cleanOptions.length > 0 ? cleanOptions : ['approve', 'deny'],
        cardHash: typeof cardHash === 'string' ? cardHash : null,
      };
      job.decision = null;
      job.status = 'approval_pending';
      await this.persist();
      return jsonResponse({ id: job.id, status: job.status }, 200);
    }

    if (method === 'POST' && pathname === '/decision') {
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      const { id, decision } = parsed.data;
      if (typeof id !== 'string' || !id) {
        return jsonResponse({ error: 'Field "id" must be a non-empty string' }, 400);
      }
      if (decision !== 'approve' && decision !== 'deny') {
        return jsonResponse({ error: 'Field "decision" must be "approve" or "deny"' }, 400);
      }
      const job = this.jobs.get(id);
      if (!job) {
        return jsonResponse({ error: 'Job not found' }, 404);
      }
      if (job.decision !== null && job.decision !== undefined) {
        return jsonResponse({ error: 'Decision already recorded' }, 409);
      }
      if (job.status !== 'approval_pending') {
        return jsonResponse({ error: 'No approval pending for this job' }, 409);
      }
      job.decision = decision;
      job.status = 'working';
      await this.persist();
      return jsonResponse({ id: job.id, decision: job.decision, status: job.status }, 200);
    }

    if (method === 'GET' && pathname === '/decision') {
      const id = url.searchParams.get('id');
      if (!id) {
        return jsonResponse({ error: 'Query parameter "id" is required' }, 400);
      }
      const job = this.jobs.get(id);
      if (!job) {
        return jsonResponse({ error: 'Job not found' }, 404);
      }
      return jsonResponse({ id: job.id, status: job.status, decision: job.decision ?? null }, 200);
    }

    if (method === 'GET' && pathname === '/reply') {
      const id = url.searchParams.get('id');
      if (!id) {
        return jsonResponse({ error: 'Query parameter "id" is required' }, 400);
      }
      const job = this.jobs.get(id);
      if (!job) {
        return jsonResponse({ error: 'Job not found' }, 404);
      }
      return jsonResponse({
        id: job.id,
        status: job.status,
        reply: job.reply,
        approval: job.approval ?? null,
      }, 200);
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true }, 200);
    }

    if (request.method === 'GET' && url.pathname === '/pair') {
      const rawCode = url.searchParams.get('code') || '';
      const norm = normalizePairCode(rawCode);
      const formatted = norm.length === 8 ? `${norm.slice(0, 4)}-${norm.slice(4)}` : rawCode.trim().toUpperCase().slice(0, 12);
      return new Response(renderPairPage(formatted), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (
      request.method === 'POST' &&
      (url.pathname === '/pair/claim' || url.pathname === '/pair/confirm' || url.pathname === '/pair/autofill')
    ) {
      const id = env.RELAY_STORE.idFromName('default');
      const stub = env.RELAY_STORE.get(id);
      return stub.fetch(request);
    }

    if (!(await isAuthorized(request, env.RELAY_TOKEN))) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const id = env.RELAY_STORE.idFromName('default');
    const stub = env.RELAY_STORE.get(id);
    return stub.fetch(request);
  },
};
