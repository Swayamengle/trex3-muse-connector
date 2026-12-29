'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '0.0.0.0';
const MAX_BODY_BYTES = 64 * 1024;
const JOB_TTL_MS = 10 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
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
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function renderPairPage(code) {
  const safeCode = code.replace(/[^A-Z0-9-]/g, '');
  const html = `<!doctype html>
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
  return html;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function isTokenValid(authHeader, expectedDigest) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice(7);
  if (!provided) {
    return false;
  }
  const providedDigest = sha256(provided);
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendEmpty(res, statusCode) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
  });
  res.end();
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = status;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail(413, 'Request body exceeds 64KB limit');
        req.pause();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('Request body must be a JSON object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', () => {
      fail(400, 'Failed to read request body');
    });
  });
}

function parseWaitSeconds(rawWait) {
  if (rawWait === null || rawWait === '') return 0;
  const parsed = Number(rawWait);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, MAX_LONG_POLL_SECONDS);
}

function createRelayServer(options = {}) {
  const token = options.token ?? process.env.RELAY_TOKEN;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('RELAY_TOKEN environment variable is required');
  }

  const jobTtlMs = options.jobTtlMs ?? JOB_TTL_MS;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const expectedDigest = sha256(token);
  const jobs = new Map();
  const waiters = new Set();
  const pairCodes = new Map();
  const rateBuckets = new Map();

  function checkRateLimit(bucket, limit, windowMs = PAIR_TTL_MS) {
    const now = Date.now();
    const list = (rateBuckets.get(bucket) || []).filter((ts) => now - ts < windowMs);
    if (list.length >= limit) {
      rateBuckets.set(bucket, list);
      return false;
    }
    list.push(now);
    rateBuckets.set(bucket, list);
    return true;
  }

  function pruneExpired(now = Date.now()) {
    for (const [id, job] of jobs) {
      if (now - job.createdAt >= jobTtlMs) {
        jobs.delete(id);
      }
    }
    for (const [key, entry] of pairCodes) {
      if (now >= entry.expiresAt) {
        pairCodes.delete(key);
      }
    }
  }

  function claimNextPendingJob() {
    for (const job of jobs.values()) {
      if (job.status === 'received' || job.status === 'pending') {
        job.status = 'working';
        return job;
      }
    }
    return null;
  }

  function notifyWaiters() {
    for (const waiter of Array.from(waiters)) {
      const job = claimNextPendingJob();
      if (!job) break;
      waiter.fulfill(job);
    }
  }

  const cleanupTimer = setInterval(() => pruneExpired(), CLEANUP_INTERVAL_MS);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  const server = http.createServer(async (req, res) => {
    try {
      pruneExpired();

      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        sendJson(res, 400, { error: 'Invalid request URL' });
        return;
      }

      const method = req.method || 'GET';
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/pair') {
        const rawCode = url.searchParams.get('code') || '';
        const norm = normalizePairCode(rawCode);
        const formatted = norm.length === 8 ? `${norm.slice(0, 4)}-${norm.slice(4)}` : rawCode.trim().toUpperCase().slice(0, 12);
        const html = renderPairPage(formatted);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html, 'utf8'),
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (method === 'POST' && pathname === '/pair/claim') {
        if (!checkRateLimit('pair_claim', PAIR_CLAIM_LIMIT)) {
          sendJson(res, 429, { error: 'Too many pairing attempts. Try again shortly.' });
          return;
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const key = normalizePairCode(body.code);
        if (!key) {
          sendJson(res, 400, { error: 'Field "code" is required' });
          return;
        }
        const entry = pairCodes.get(key);
        if (!entry) {
          sendJson(res, 404, { error: 'Pairing code not found or expired' });
          return;
        }
        if (Date.now() >= entry.expiresAt) {
          pairCodes.delete(key);
          sendJson(res, 410, { error: 'Pairing code expired' });
          return;
        }
        if (entry.used) {
          sendJson(res, 410, { error: 'Pairing code already used' });
          return;
        }
        entry.used = true;
        sendJson(res, 200, { relayUrl: entry.relayUrl, token: entry.token });
        return;
      }

      if (method === 'POST' && pathname === '/pair/confirm') {
        if (!checkRateLimit('pair_confirm', PAIR_CLAIM_LIMIT)) {
          sendJson(res, 429, { error: 'Too many pairing confirmations. Try again shortly.' });
          return;
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const key = normalizePairCode(body.code);
        if (!key) {
          sendJson(res, 400, { error: 'Field "code" is required' });
          return;
        }
        const entry = pairCodes.get(key);
        if (!entry) {
          sendJson(res, 404, { error: 'Pairing code not found or expired' });
          return;
        }
        if (Date.now() >= entry.expiresAt) {
          pairCodes.delete(key);
          sendJson(res, 410, { error: 'Pairing code expired' });
          return;
        }
        if (entry.used) {
          sendJson(res, 410, { error: 'Pairing code already used' });
          return;
        }
        entry.phoneConfirmed = true;
        sendJson(res, 200, { ok: true, code: entry.code, phoneConfirmed: true });
        return;
      }

      if (method === 'POST' && pathname === '/pair/autofill') {
        if (!checkRateLimit('pair_autofill', PAIR_CLAIM_LIMIT)) {
          sendJson(res, 429, { error: 'Too many auto-fill attempts. Try again shortly.' });
          return;
        }
        const now = Date.now();
        let candidate = null;
        for (const entry of pairCodes.values()) {
          if (now >= entry.expiresAt) continue;
          if (entry.used || !entry.phoneConfirmed || !entry.exeApproved) continue;
          if (!candidate || (entry.approvedAt || 0) >= (candidate.approvedAt || 0)) {
            candidate = entry;
          }
        }
        if (!candidate) {
          sendJson(res, 404, { error: 'No approved pairing waiting. Confirm on phone and tap Send config on laptop.' });
          return;
        }
        candidate.used = true;
        sendJson(res, 200, { relayUrl: candidate.relayUrl, token: candidate.token, code: candidate.code });
        return;
      }

      if (!isTokenValid(req.headers.authorization, expectedDigest)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (method === 'POST' && pathname === '/pair/create') {
        if (!checkRateLimit('pair_create', PAIR_CREATE_LIMIT)) {
          sendJson(res, 429, { error: 'Too many pairing codes created. Wait a few minutes.' });
          return;
        }
        const code = generatePairCode();
        const key = normalizePairCode(code);
        const proto = (req.headers['x-forwarded-proto'] || 'http').toString().split(',')[0].trim();
        const host = (req.headers.host || 'localhost').toString().trim();
        const relayUrl = `${proto}://${host}`;
        const expiresAt = Date.now() + PAIR_TTL_MS;
        pairCodes.set(key, {
          code,
          relayUrl,
          token,
          expiresAt,
          used: false,
          phoneConfirmed: false,
          exeApproved: false,
          createdAt: Date.now(),
          approvedAt: 0,
        });
        sendJson(res, 201, {
          code,
          expiresAt,
          pairUrl: `${relayUrl}/pair?code=${encodeURIComponent(code)}`,
        });
        return;
      }

      if (method === 'GET' && pathname === '/pair/status') {
        const key = normalizePairCode(url.searchParams.get('code') || '');
        if (!key) {
          sendJson(res, 400, { error: 'Query parameter "code" is required' });
          return;
        }
        const entry = pairCodes.get(key);
        if (!entry) {
          sendJson(res, 404, { error: 'Pairing code not found or expired' });
          return;
        }
        sendJson(res, 200, {
          code: entry.code,
          expiresAt: entry.expiresAt,
          phoneConfirmed: Boolean(entry.phoneConfirmed),
          exeApproved: Boolean(entry.exeApproved),
          used: Boolean(entry.used),
        });
        return;
      }

      if (method === 'POST' && pathname === '/pair/approve') {
        const body = await readJsonBody(req, maxBodyBytes);
        const key = normalizePairCode(body.code);
        if (!key) {
          sendJson(res, 400, { error: 'Field "code" is required' });
          return;
        }
        const entry = pairCodes.get(key);
        if (!entry) {
          sendJson(res, 404, { error: 'Pairing code not found or expired' });
          return;
        }
        if (Date.now() >= entry.expiresAt) {
          pairCodes.delete(key);
          sendJson(res, 410, { error: 'Pairing code expired' });
          return;
        }
        if (entry.used) {
          sendJson(res, 410, { error: 'Pairing code already used' });
          return;
        }
        if (!entry.phoneConfirmed) {
          sendJson(res, 409, { error: 'Phone has not confirmed yet' });
          return;
        }
        entry.exeApproved = true;
        entry.approvedAt = Date.now();
        sendJson(res, 200, { ok: true, code: entry.code, exeApproved: true });
        return;
      }

      if (method === 'POST' && pathname === '/prompt') {
        const body = await readJsonBody(req, maxBodyBytes);
        if (typeof body.text !== 'string' || body.text.trim().length === 0) {
          sendJson(res, 400, { error: 'Field "text" must be a non-empty string' });
          return;
        }
        const id = crypto.randomUUID();
        jobs.set(id, {
          id,
          text: body.text,
          status: 'received',
          reply: null,
          approval: null,
          decision: null,
          createdAt: Date.now(),
        });
        sendJson(res, 201, { id, status: 'received' });
        notifyWaiters();
        return;
      }

      if (method === 'GET' && pathname === '/prompt/next') {
        const job = claimNextPendingJob();
        if (job) {
          sendJson(res, 200, { id: job.id, text: job.text });
          return;
        }

        const waitSeconds = parseWaitSeconds(url.searchParams.get('wait'));
        if (waitSeconds <= 0) {
          sendEmpty(res, 204);
          return;
        }

        let settled = false;
        let timer = null;
        const waiter = {
          fulfill(nextJob) {
            if (settled) return;
            settled = true;
            waiters.delete(waiter);
            if (timer) clearTimeout(timer);
            req.removeListener('close', onClose);
            sendJson(res, 200, { id: nextJob.id, text: nextJob.text });
          },
          cancel(sendNoContent) {
            if (settled) return;
            settled = true;
            waiters.delete(waiter);
            if (timer) clearTimeout(timer);
            req.removeListener('close', onClose);
            if (sendNoContent) {
              sendEmpty(res, 204);
            }
          },
        };
        const onClose = () => {
          waiter.cancel(false);
        };
        waiters.add(waiter);
        req.on('close', onClose);
        timer = setTimeout(() => {
          waiter.cancel(true);
        }, Math.round(waitSeconds * 1000));
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
        return;
      }

      if (method === 'POST' && pathname === '/reply') {
        const body = await readJsonBody(req, maxBodyBytes);
        if (typeof body.id !== 'string' || body.id.length === 0) {
          sendJson(res, 400, { error: 'Field "id" must be a non-empty string' });
          return;
        }
        if (typeof body.text !== 'string') {
          sendJson(res, 400, { error: 'Field "text" must be a string' });
          return;
        }
        const job = jobs.get(body.id);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        job.reply = body.text;
        job.status = 'done';
        sendJson(res, 200, { id: job.id, status: job.status });
        return;
      }

      if (method === 'POST' && pathname === '/approval') {
        const body = await readJsonBody(req, maxBodyBytes);
        if (typeof body.id !== 'string' || body.id.length === 0) {
          sendJson(res, 400, { error: 'Field "id" must be a non-empty string' });
          return;
        }
        if (typeof body.text !== 'string' || body.text.trim().length === 0) {
          sendJson(res, 400, { error: 'Field "text" must be a non-empty string' });
          return;
        }
        const job = jobs.get(body.id);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        const options = Array.isArray(body.options)
          ? body.options.filter((o) => typeof o === 'string' && o.trim())
          : ['approve', 'deny'];
        job.approval = {
          text: body.text.trim(),
          options: options.length > 0 ? options : ['approve', 'deny'],
          cardHash: typeof body.cardHash === 'string' ? body.cardHash : null,
        };
        job.decision = null;
        job.status = 'approval_pending';
        sendJson(res, 200, { id: job.id, status: job.status });
        return;
      }

      if (method === 'POST' && pathname === '/decision') {
        const body = await readJsonBody(req, maxBodyBytes);
        if (typeof body.id !== 'string' || body.id.length === 0) {
          sendJson(res, 400, { error: 'Field "id" must be a non-empty string' });
          return;
        }
        if (body.decision !== 'approve' && body.decision !== 'deny') {
          sendJson(res, 400, { error: 'Field "decision" must be "approve" or "deny"' });
          return;
        }
        const job = jobs.get(body.id);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        if (job.decision !== null && job.decision !== undefined) {
          sendJson(res, 409, { error: 'Decision already recorded' });
          return;
        }
        if (job.status !== 'approval_pending') {
          sendJson(res, 409, { error: 'No approval pending for this job' });
          return;
        }
        job.decision = body.decision;
        job.status = 'working';
        sendJson(res, 200, { id: job.id, decision: job.decision, status: job.status });
        return;
      }

      if (method === 'GET' && pathname === '/decision') {
        const id = url.searchParams.get('id');
        if (!id) {
          sendJson(res, 400, { error: 'Query parameter "id" is required' });
          return;
        }
        const job = jobs.get(id);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        sendJson(res, 200, { id: job.id, status: job.status, decision: job.decision ?? null });
        return;
      }

      if (method === 'GET' && pathname === '/reply') {
        const id = url.searchParams.get('id');
        if (!id) {
          sendJson(res, 400, { error: 'Query parameter "id" is required' });
          return;
        }
        const job = jobs.get(id);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        sendJson(res, 200, {
          id: job.id,
          status: job.status,
          reply: job.reply,
          approval: job.approval ?? null,
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const statusCode = Number.isInteger(err && err.statusCode) ? err.statusCode : 500;
      const message = statusCode < 500 ? err.message : 'Internal server error';
      if (!res.headersSent) {
        sendJson(res, statusCode, { error: message });
      } else {
        res.end();
      }
      if (statusCode === 413) {
        if (res.writableEnded && !res.writableFinished) {
          res.once('finish', () => req.destroy());
        } else {
          req.destroy();
        }
      }
    }
  });

  server.on('close', () => {
    clearInterval(cleanupTimer);
    for (const waiter of Array.from(waiters)) {
      waiter.cancel(true);
    }
  });

  return server;
}

if (require.main === module) {
  let server;
  try {
    server = createRelayServer();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const rawPort = process.env.PORT;
  const port = rawPort !== undefined && rawPort !== '' ? Number(rawPort) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid PORT: ${rawPort}`);
    process.exit(1);
  }

  const host = (process.env.HOST || DEFAULT_HOST).trim() || DEFAULT_HOST;
  server.listen(port, host, () => {
    const addr = server.address();
    console.log(`relay listening on ${host}:${addr.port}`);
  });
}

module.exports = { createRelayServer, MAX_BODY_BYTES, JOB_TTL_MS, MAX_LONG_POLL_SECONDS };
