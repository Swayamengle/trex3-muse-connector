'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const DEFAULT_PORT = 8787;
const MAX_BODY_BYTES = 64 * 1024;
const JOB_TTL_MS = 10 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;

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
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendEmpty(res, statusCode) {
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

function createRelayServer(options = {}) {
  const token = options.token ?? process.env.RELAY_TOKEN;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('RELAY_TOKEN environment variable is required');
  }

  const jobTtlMs = options.jobTtlMs ?? JOB_TTL_MS;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const expectedDigest = sha256(token);
  const jobs = new Map();

  function pruneExpired(now = Date.now()) {
    for (const [id, job] of jobs) {
      if (now - job.createdAt >= jobTtlMs) {
        jobs.delete(id);
      }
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
          status: 'pending',
          reply: null,
          createdAt: Date.now(),
        });
        sendJson(res, 201, { id, status: 'pending' });
        return;
      }

      if (method === 'GET' && pathname === '/prompt/next') {
        for (const job of jobs.values()) {
          if (job.status === 'pending') {
            job.status = 'working';
            sendJson(res, 200, { id: job.id, text: job.text });
            return;
          }
        }
        sendEmpty(res, 204);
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
        sendJson(res, 200, { id: job.id, status: job.status, reply: job.reply });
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

  server.listen(port, () => {
    const addr = server.address();
    console.log(`relay listening on port ${addr.port}`);
  });
}

module.exports = { createRelayServer, MAX_BODY_BYTES, JOB_TTL_MS };
