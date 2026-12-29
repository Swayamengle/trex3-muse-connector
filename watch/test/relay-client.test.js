'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRelayServer } = require('../../relay/server.js');

const WATCH_DIR = path.resolve(__dirname, '..');

function loadEsmAsDataUrl(filePath, replacements = {}) {
  let code = fs.readFileSync(filePath, 'utf8');
  for (const [from, to] of Object.entries(replacements)) {
    code = code.replaceAll(from, to);
  }
  return `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
}

async function loadWatchModules() {
  const constantsUrl = loadEsmAsDataUrl(path.join(WATCH_DIR, 'utils', 'constants.js'));
  const relayClientUrl = loadEsmAsDataUrl(path.join(WATCH_DIR, 'app-side', 'relay-client.js'), {
    '../utils/constants.js': constantsUrl,
  });
  const constants = await import(constantsUrl);
  const relayClient = await import(relayClientUrl);
  return { constants, relayClient };
}

function makeSettings(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, value);
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function makeZeppStyleFetch({ parseJson = false } = {}) {
  return async function zeppFetch(opts) {
    const res = await fetch(opts.url, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body,
      signal: opts.timeout ? AbortSignal.timeout(opts.timeout) : undefined,
    });
    const text = await res.text();
    let body = text;
    if (parseJson && text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return {
      status: res.status,
      statusText: res.statusText,
      headers: Object.fromEntries(res.headers.entries()),
      body,
    };
  };
}

async function startRelay(token) {
  const server = createRelayServer({ token });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('constants use exact settingsStorage keys, methods, and adaptive polling intervals', async () => {
  const { constants, relayClient } = await loadWatchModules();
  assert.equal(constants.SETTINGS_KEYS.RELAY_URL, 'relayUrl');
  assert.equal(constants.SETTINGS_KEYS.RELAY_TOKEN, 'relayToken');
  assert.equal(constants.METHODS.PING, 'ping');
  assert.equal(constants.METHODS.PROMPT, 'prompt');
  assert.equal(constants.METHODS.STATUS, 'status');
  assert.equal(constants.METHODS.DECISION, 'decision');
  assert.equal(constants.TIMING.POLL_FAST_MS, 500);
  assert.equal(constants.TIMING.POLL_MEDIUM_MS, 1000);
  assert.equal(constants.TIMING.POLL_SLOW_MS, 2000);
  assert.equal(constants.TIMING.APPROVAL_POLL_MS, 500);
  assert.equal(constants.TIMING.POLL_TIMEOUT_MS, 150000);
  assert.equal(constants.TIMING.REQUEST_TIMEOUT_MS, 300000);
  assert.equal(constants.MISSING_SETTINGS_ERROR, 'Set relay URL and token in Zepp app settings');
  assert.equal(relayClient.getAdaptivePollDelayMs(0), 500);
  assert.equal(relayClient.getAdaptivePollDelayMs(9999), 500);
  assert.equal(relayClient.getAdaptivePollDelayMs(10000), 1000);
  assert.equal(relayClient.getAdaptivePollDelayMs(29999), 1000);
  assert.equal(relayClient.getAdaptivePollDelayMs(30000), 2000);
});

test('normalizeRelayUrl accepts clean URLs and rejects invalid ones', async () => {
  const { relayClient } = await loadWatchModules();
  const { normalizeRelayUrl } = relayClient;

  assert.deepEqual(normalizeRelayUrl('HTTPS://relay.example.com///'), {
    ok: true,
    url: 'https://relay.example.com',
    host: 'relay.example.com',
  });
  assert.deepEqual(normalizeRelayUrl('  http://127.0.0.1:8787/api/  '), {
    ok: true,
    url: 'http://127.0.0.1:8787/api',
    host: '127.0.0.1:8787',
  });

  assert.equal(normalizeRelayUrl('').ok, false);
  assert.equal(normalizeRelayUrl('ftp://relay.example.com').ok, false);
  assert.equal(normalizeRelayUrl('https://relay.example.com?a=1').ok, false);
  assert.equal(normalizeRelayUrl('https://relay.example.com#hash').ok, false);
  assert.equal(normalizeRelayUrl('https://user:pass@relay.example.com').ok, false);
});

test('ping and askPrompt complete full round trip against real relay/server.js', async () => {
  const { constants, relayClient } = await loadWatchModules();
  const token = crypto.randomBytes(16).toString('hex');
  const relay = await startRelay(token);

  try {
    const client = relayClient.createRelayClient({
      fetchFn: makeZeppStyleFetch({ parseJson: false }),
      settingsLib: makeSettings({
        [constants.SETTINGS_KEYS.RELAY_URL]: `${relay.baseUrl}/`,
        [constants.SETTINGS_KEYS.RELAY_TOKEN]: token,
      }),
      pollIntervalMs: 10,
      pollTimeoutMs: 2000,
    });

    const pingRes = await client.ping();
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.configured, true);

    // Simulate laptop connector picking up the job after the first poll and replying.
    let workerDone = false;
    const promptPromise = client.askPrompt('Check status');
    const workerTimer = setTimeout(async () => {
      const nextRes = await fetch(`${relay.baseUrl}/prompt/next`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(nextRes.status, 200);
      const job = await nextRes.json();
      assert.equal(job.text, 'Check status');

      const replyRes = await fetch(`${relay.baseUrl}/reply`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ id: job.id, text: 'echo: Check status' }),
      });
      assert.equal(replyRes.status, 200);
      workerDone = true;
    }, 35);

    const result = await promptPromise;
    clearTimeout(workerTimer);
    assert.equal(workerDone, true);
    assert.deepEqual(result, { ok: true, reply: 'echo: Check status' });
  } finally {
    await relay.close();
  }
});

test('supports pre-parsed object response bodies from Zepp OS fetch', async () => {
  const { constants, relayClient } = await loadWatchModules();
  const token = crypto.randomBytes(16).toString('hex');
  const relay = await startRelay(token);

  try {
    const client = relayClient.createRelayClient({
      fetchFn: makeZeppStyleFetch({ parseJson: true }),
      settingsLib: makeSettings({
        [constants.SETTINGS_KEYS.RELAY_URL]: relay.baseUrl,
        [constants.SETTINGS_KEYS.RELAY_TOKEN]: token,
      }),
      pollIntervalMs: 10,
      pollTimeoutMs: 1000,
    });

    const pingRes = await client.ping();
    assert.equal(pingRes.ok, true);
  } finally {
    await relay.close();
  }
});

test('returns exact missing-settings message and handles timeout, auth, HTTP, and network errors', async () => {
  const { constants, relayClient } = await loadWatchModules();
  const realToken = crypto.randomBytes(16).toString('hex');
  const wrongToken = crypto.randomBytes(16).toString('hex');
  const relay = await startRelay(realToken);

  try {
    // Missing settings
    const emptyClient = relayClient.createRelayClient({
      fetchFn: makeZeppStyleFetch(),
      settingsLib: makeSettings(),
    });
    assert.deepEqual(await emptyClient.ping(), {
      ok: false,
      error: constants.MISSING_SETTINGS_ERROR,
    });
    assert.deepEqual(await emptyClient.askPrompt('hi'), {
      ok: false,
      error: constants.MISSING_SETTINGS_ERROR,
    });

    // Wrong token
    const badTokenClient = relayClient.createRelayClient({
      fetchFn: makeZeppStyleFetch(),
      settingsLib: makeSettings({
        [constants.SETTINGS_KEYS.RELAY_URL]: relay.baseUrl,
        [constants.SETTINGS_KEYS.RELAY_TOKEN]: wrongToken,
      }),
    });
    const badAuth = await badTokenClient.askPrompt('hi');
    assert.equal(badAuth.ok, false);
    assert.match(badAuth.error, /401/);

    // Polling timeout using fake clock
    let now = 0;
    const timeoutClient = relayClient.createRelayClient({
      fetchFn: async (opts) => {
        if (opts.url.endsWith('/prompt')) {
          return { status: 201, body: JSON.stringify({ id: 'job-1', status: 'pending' }) };
        }
        return { status: 200, body: JSON.stringify({ id: 'job-1', status: 'pending', reply: null }) };
      },
      settingsLib: makeSettings({
        [constants.SETTINGS_KEYS.RELAY_URL]: relay.baseUrl,
        [constants.SETTINGS_KEYS.RELAY_TOKEN]: realToken,
      }),
      sleepFn: async (ms) => {
        now += ms;
      },
      nowFn: () => now,
      pollIntervalMs: 3000,
      pollTimeoutMs: 150000,
    });
    const timedOut = await timeoutClient.askPrompt('slow');
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.error, /timed out/i);
    assert.equal(now, 150000);

    // Network error
    const offlineClient = relayClient.createRelayClient({
      fetchFn: async () => {
        throw new Error('ECONNREFUSED');
      },
      settingsLib: makeSettings({
        [constants.SETTINGS_KEYS.RELAY_URL]: relay.baseUrl,
        [constants.SETTINGS_KEYS.RELAY_TOKEN]: realToken,
      }),
    });
    assert.equal((await offlineClient.ping()).ok, false);

    // Non-JSON /health response
    const weirdServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('not json');
    });
    await new Promise((resolve) => weirdServer.listen(0, '127.0.0.1', resolve));
    const weirdPort = weirdServer.address().port;
    try {
      const weirdClient = relayClient.createRelayClient({
        fetchFn: makeZeppStyleFetch(),
        settingsLib: makeSettings({
          [constants.SETTINGS_KEYS.RELAY_URL]: `http://127.0.0.1:${weirdPort}`,
          [constants.SETTINGS_KEYS.RELAY_TOKEN]: realToken,
        }),
      });
      assert.equal((await weirdClient.ping()).ok, false);
    } finally {
      await new Promise((resolve) => weirdServer.close(resolve));
    }
  } finally {
    await relay.close();
  }
});

test('claimPairing parses full link and short code and claims once against real relay/server.js', async () => {
  const { constants, relayClient } = await loadWatchModules();
  const token = crypto.randomBytes(16).toString('hex');
  const relay = await startRelay(token);

  try {
    const createRes = await fetch(`${relay.baseUrl}/pair/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();

    const parsedFull = relayClient.parsePairInput(created.pairUrl);
    assert.equal(parsedFull.ok, true);
    assert.equal(parsedFull.relayUrl, relay.baseUrl);
    assert.equal(parsedFull.code, created.code);

    const parsedShort = relayClient.parsePairInput(created.code, `${relay.baseUrl}/`);
    assert.equal(parsedShort.ok, true);
    assert.equal(parsedShort.relayUrl, relay.baseUrl);

    const client = relayClient.createRelayClient({
      fetchFn: makeZeppStyleFetch(),
      settingsLib: makeSettings(),
    });
    const claimed = await client.claimPairing(created.pairUrl);
    assert.equal(claimed.ok, true);
    assert.equal(claimed.relayUrl, relay.baseUrl);
    assert.equal(claimed.token, token);

    // Second claim must fail (one-time code).
    const dup = await client.claimPairing(created.pairUrl);
    assert.equal(dup.ok, false);
    assert.match(dup.error, /410/);
  } finally {
    await relay.close();
  }
});

test('app.json matches Muse Connector T-Rex 3 v3 spec and all referenced files exist', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(WATCH_DIR, 'app.json'), 'utf8'));
  assert.equal(manifest.configVersion, 'v3');
  assert.equal(manifest.app.appName, 'Muse Connector');
  assert.equal(manifest.runtime.apiVersion.minVersion, '4.0');

  const target = manifest.targets['t-rex-3'];
  assert.ok(target);
  assert.equal(target.designWidth, 480);
  assert.deepEqual(target.platforms.map((p) => p.deviceSource).sort(), [8716544, 8716545, 8716547]);

  for (const pagePath of target.module.page.pages) {
    assert.ok(fs.existsSync(path.join(WATCH_DIR, `${pagePath}.js`)));
  }
  assert.ok(fs.existsSync(path.join(WATCH_DIR, `${target.module['app-side'].path}.js`)));
  assert.ok(fs.existsSync(path.join(WATCH_DIR, `${target.module.setting.path}.js`)));
  assert.ok(fs.existsSync(path.join(WATCH_DIR, 'app.js')));
  assert.ok(fs.existsSync(path.join(WATCH_DIR, 'assets', 't-rex-3', manifest.app.icon)));
});
