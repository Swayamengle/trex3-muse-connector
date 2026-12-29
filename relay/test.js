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

    // 3. Submit prompt -> 201 { id, status: "received" }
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
    assert.equal(submitted.status, 'received');

    // 4. Fetch reply while received (before pickup)
    const receivedReplyRes = await fetch(`${baseUrl}/reply?id=${encodeURIComponent(submitted.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(receivedReplyRes.status, 200);
    assert.deepEqual(await receivedReplyRes.json(), {
      id: submitted.id,
      status: 'received',
      reply: null,
      approval: null,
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
      approval: null,
    });

    // 6. Empty queue without wait returns 204 immediately
    const emptyNextRes = await fetch(`${baseUrl}/prompt/next`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(emptyNextRes.status, 204);

    // 7. Long-poll timeout returns 204 after ~wait seconds
    const lpTimeoutStart = Date.now();
    const lpTimeoutRes = await fetch(`${baseUrl}/prompt/next?wait=0.2`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const lpTimeoutElapsed = Date.now() - lpTimeoutStart;
    assert.equal(lpTimeoutRes.status, 204);
    assert.ok(lpTimeoutElapsed >= 150, `Expected >=150ms long-poll timeout, got ${lpTimeoutElapsed}ms`);

    // 8. Long-poll wakes up immediately when a new prompt arrives
    const lpPromptText = 'instant wakeup prompt';
    const lpStart = Date.now();
    const lpPromise = fetch(`${baseUrl}/prompt/next?wait=5`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const lpSubmitRes = await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: lpPromptText }),
    });
    assert.equal(lpSubmitRes.status, 201);
    const lpSubmitted = await lpSubmitRes.json();
    assert.equal(lpSubmitted.status, 'received');

    const lpGotRes = await lpPromise;
    const lpElapsed = Date.now() - lpStart;
    assert.equal(lpGotRes.status, 200);
    assert.deepEqual(await lpGotRes.json(), {
      id: lpSubmitted.id,
      text: lpPromptText,
    });
    assert.ok(lpElapsed < 1000, `Expected immediate long-poll wakeup, got ${lpElapsed}ms`);

    // 8b. Approval request + one-time decision enforcement
    const approvalRes = await fetch(`${baseUrl}/approval`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: submitted.id,
        text: 'Allow running command?',
        options: ['approve', 'deny'],
      }),
    });
    assert.equal(approvalRes.status, 200);
    assert.deepEqual(await approvalRes.json(), {
      id: submitted.id,
      status: 'approval_pending',
    });

    const pendingApprovalReply = await fetch(`${baseUrl}/reply?id=${encodeURIComponent(submitted.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(pendingApprovalReply.status, 200);
    assert.deepEqual(await pendingApprovalReply.json(), {
      id: submitted.id,
      status: 'approval_pending',
      reply: null,
      approval: {
        text: 'Allow running command?',
        options: ['approve', 'deny'],
        cardHash: null,
      },
    });

    const badDecisionRes = await fetch(`${baseUrl}/decision`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: submitted.id, decision: 'always' }),
    });
    assert.equal(badDecisionRes.status, 400);

    const decisionRes = await fetch(`${baseUrl}/decision`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: submitted.id, decision: 'approve' }),
    });
    assert.equal(decisionRes.status, 200);
    assert.deepEqual(await decisionRes.json(), {
      id: submitted.id,
      decision: 'approve',
      status: 'working',
    });

    // Second decision must be rejected (one-time only).
    const dupDecisionRes = await fetch(`${baseUrl}/decision`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: submitted.id, decision: 'deny' }),
    });
    assert.equal(dupDecisionRes.status, 409);

    const getDecisionRes = await fetch(`${baseUrl}/decision?id=${encodeURIComponent(submitted.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(getDecisionRes.status, 200);
    assert.deepEqual(await getDecisionRes.json(), {
      id: submitted.id,
      status: 'working',
      decision: 'approve',
    });

    // 9. Post reply -> done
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

    // 10. Fetch completed reply
    const doneReplyRes = await fetch(`${baseUrl}/reply?id=${encodeURIComponent(submitted.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(doneReplyRes.status, 200);
    assert.deepEqual(await doneReplyRes.json(), {
      id: submitted.id,
      status: 'done',
      reply: replyText,
      approval: {
        text: 'Allow running command?',
        options: ['approve', 'deny'],
        cardHash: null,
      },
    });

    // 11. Oversized payload returns 413 JSON error
    const tooBigRes = await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'a'.repeat(MAX_BODY_BYTES + 100) }),
    });
    assert.equal(tooBigRes.status, 413);
    assert.ok((await tooBigRes.json()).error);

    // 12. QR pairing flow: /pair/create (auth) -> /pair (HTML) -> /pair/claim (one-time)
    const unauthPairRes = await fetch(`${baseUrl}/pair/create`, { method: 'POST' });
    assert.equal(unauthPairRes.status, 401);

    const createPairRes = await fetch(`${baseUrl}/pair/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(createPairRes.status, 201);
    const createdPair = await createPairRes.json();
    assert.match(createdPair.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.ok(createdPair.pairUrl.includes('/pair?code='));

    const pairPageRes = await fetch(`${baseUrl}/pair?code=${encodeURIComponent(createdPair.code)}`);
    assert.equal(pairPageRes.status, 200);
    const pairHtml = await pairPageRes.text();
    assert.ok(pairHtml.includes(createdPair.code));
    assert.ok(!pairHtml.includes(token), 'Pair HTML page must never expose bearer token');

    const claimRes = await fetch(`${baseUrl}/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: createdPair.code.toLowerCase().replace('-', ' ') }),
    });
    assert.equal(claimRes.status, 200);
    const claimed = await claimRes.json();
    assert.equal(claimed.token, token);
    assert.equal(claimed.relayUrl, baseUrl);

    // Second claim must fail (one-time code).
    const dupClaimRes = await fetch(`${baseUrl}/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: createdPair.code }),
    });
    assert.equal(dupClaimRes.status, 410);

    // 13. Auto-fill pairing flow: create -> approve before confirm (409) -> confirm -> approve -> autofill -> dup (404)
    const afCreateRes = await fetch(`${baseUrl}/pair/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(afCreateRes.status, 201);
    const afPair = await afCreateRes.json();

    // Auto-fill before confirmation/approval must return 404.
    const afEarlyRes = await fetch(`${baseUrl}/pair/autofill`, { method: 'POST' });
    assert.equal(afEarlyRes.status, 404);

    // Exe cannot approve before phone confirms.
    const afApproveEarly = await fetch(`${baseUrl}/pair/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ code: afPair.code }),
    });
    assert.equal(afApproveEarly.status, 409);

    // Phone confirms via /pair/confirm.
    const afConfirmRes = await fetch(`${baseUrl}/pair/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: afPair.code }),
    });
    assert.equal(afConfirmRes.status, 200);
    assert.equal((await afConfirmRes.json()).phoneConfirmed, true);

    // Exe checks /pair/status.
    const afStatus1 = await fetch(`${baseUrl}/pair/status?code=${encodeURIComponent(afPair.code)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(afStatus1.status, 200);
    const afSt1 = await afStatus1.json();
    assert.equal(afSt1.phoneConfirmed, true);
    assert.equal(afSt1.exeApproved, false);
    assert.equal(afSt1.used, false);

    // Exe approves ("Send config").
    const afApproveRes = await fetch(`${baseUrl}/pair/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ code: afPair.code }),
    });
    assert.equal(afApproveRes.status, 200);
    assert.equal((await afApproveRes.json()).exeApproved, true);

    // Zepp settings Auto-fill fetches once.
    const afFillRes = await fetch(`${baseUrl}/pair/autofill`, { method: 'POST' });
    assert.equal(afFillRes.status, 200);
    const afFilled = await afFillRes.json();
    assert.equal(afFilled.relayUrl, baseUrl);
    assert.equal(afFilled.token, token);
    assert.equal(afFilled.code, afPair.code);

    // Second auto-fill must fail (one-time).
    const afDupRes = await fetch(`${baseUrl}/pair/autofill`, { method: 'POST' });
    assert.equal(afDupRes.status, 404);

    // Exe status reflects used=true.
    const afStatus2 = await fetch(`${baseUrl}/pair/status?code=${encodeURIComponent(afPair.code)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(afStatus2.status, 200);
    assert.equal((await afStatus2.json()).used, true);

    console.log('relay test passed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
