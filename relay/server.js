'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '0.0.0.0';
const MAX_BODY_BYTES = 64 * 1024;
const JOB_TTL_MS = 10 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_LONG_POLL_SECONDS = 25;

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

  function pruneExpired(now = Date.now()) {
    for (const [id, job] of jobs) {
      if (now - job.createdAt >= jobTtlMs) {
        jobs.delete(id);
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

      if (!isTokenValid(req.headers.authorization, expectedDigest)) {
        sendJson(res, 401, { error: 'Unauthorized' });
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
