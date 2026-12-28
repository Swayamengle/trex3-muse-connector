'use strict';

const assert = require('node:assert/strict');
const { createRelayServer, MAX_BODY_BYTES } = require('./server');

async function run() {
  const token = 'test-secret-token-for-relay-roundtrip';
  const server = createRelayServer({ token });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. Health endpoint is public
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    // 2. Protected routes return 401 on missing or wrong token
    const missingAuthRes = await fetch(`${baseUrl}/prompt/next`);
    assert.equal(missingAuthRes.status, 401);
    assert.ok((await missingAuthRes.json()).error);

    const wrongAuthRes = await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'should fail' }),
    });
    assert.equal(wrongAuthRes.status, 401);
    assert.ok((await wrongAuthRes.json()).error);

    // 3. Submit prompt -> 201 { id, status: "pending" }
    const promptText = 'hello from trex3';
    const submitRes = await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: promptText }),
    });
    assert.equal(submitRes.status, 201);
    const submitted = await submitRes.json();
    assert.equal(typeof submitted.id, 'string');
    assert.ok(submitted.id.length > 0);
    assert.equal(submitted.status, 'pending');

    // 4. Fetch reply while pending
    const pendingReplyRes = await fetch(`${baseUrl}/reply?id=${encodeURIComponent(submitted.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(pendingReplyRes.status, 200);
    assert.deepEqual(await pendingReplyRes.json(), {
      id: submitted.id,
      status: 'pending',
      reply: null,
    });

    // 5. Pickup next pending job -> marks working
    const nextRes = await fetch(`${baseUrl}/prompt/next`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(nextRes.status, 200);
    assert.deepEqual(await nextRes.json(), {
      id: submitted.id,
      text: promptText,
    });

    const workingReplyRes = await fetch(`${baseUrl}/reply?id=${encodeURIComponent(submitted.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(workingReplyRes.status, 200);
    assert.deepEqual(await workingReplyRes.json(), {
      id: submitted.id,
      status: 'working',
      reply: null,
    });

    // 6. Empty queue returns 204
    const emptyNextRes = await fetch(`${baseUrl}/prompt/next`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(emptyNextRes.status, 204);

    // 7. Post reply -> done
    const replyText = `echo: ${promptText}`;
    const postReplyRes = await fetch(`${baseUrl}/reply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: submitted.id, text: replyText }),
    });
    assert.equal(postReplyRes.status, 200);
    assert.deepEqual(await postReplyRes.json(), {
      id: submitted.id,
      status: 'done',
    });

    // 8. Fetch completed reply
    const doneReplyRes = await fetch(`${baseUrl}/reply?id=${encodeURIComponent(submitted.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(doneReplyRes.status, 200);
    assert.deepEqual(await doneReplyRes.json(), {
      id: submitted.id,
      status: 'done',
      reply: replyText,
    });

    // 9. Oversized payload returns 413 JSON error
    const tooBigRes = await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'a'.repeat(MAX_BODY_BYTES + 100) }),
    });
    assert.equal(tooBigRes.status, 413);
    assert.ok((await tooBigRes.json()).error);

    console.log('relay test passed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
