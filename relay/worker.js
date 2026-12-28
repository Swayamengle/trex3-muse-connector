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
    this.waiters = [];
    this.loaded = false;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const saved = await this.ctx.storage.get('jobs');
    if (saved && typeof saved === 'object') {
      for (const [id, job] of Object.entries(saved)) {
        this.jobs.set(id, job);
      }
    }
    this.loaded = true;
    await this.pruneExpired();
  }

  async persist() {
    await this.ctx.storage.put('jobs', Object.fromEntries(this.jobs));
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

    if (!(await isAuthorized(request, env.RELAY_TOKEN))) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const id = env.RELAY_STORE.idFromName('default');
    const stub = env.RELAY_STORE.get(id);
    return stub.fetch(request);
  },
};
