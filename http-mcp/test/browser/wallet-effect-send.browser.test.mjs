// How a testnet-tp1 payment or Agreement CREATE leaves the wallet: the shipped runtime's confirm and broadcast through
// the installed effect transport, with a real loopback receiver where the receiver's behaviour is what is tested.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { checkAuthentication, clockRows, transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { nodeTook } from '../helpers/node-broadcast-answer.mjs';
import { settle, within } from '../helpers/wallet-fence-doubles.mjs';
import { createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { EFFECT_REPLY_MAX_BYTES, installEffectTransport } from '../../public/portal/embedded-wallet/effect-transport.mjs';
import { AGREEMENT_CREATE_JOURNAL_MAX_BYTES } from '../../public/portal/agreement-create-limits.mjs';
import { RPC_AUTH_CLOCK_DB_NAME } from '../../public/portal/embedded-wallet/rpc-auth-clock.mjs';

const KINDS = ['pay', 'create'];
const STAGES = { confirmTx: 'confirm', broadcastTx: 'broadcast' };
const BINDING_MAX_BYTES = 262_144;
const limited = { timeout: 60_000 };
const networkFetch = globalThis.fetch;
async function until(t, reached, sending, step) {
  let ended = false;
  sending.then(() => { ended = true; }, () => { ended = true; });
  const deadline = performance.now() + 30_000;
  while (!reached()) {
    t.signal.throwIfAborted();
    if (ended) {
      const result = await sending;
      assert.fail(`The wallet finished before ${step}: ${result.error?.code ?? 'completed'}`);
    }
    assert.ok(performance.now() < deadline, `Waiting for ${step}`);
    await settle();
  }
}
// Reading a response body takes several turns of the event loop.
const idle = async () => { for (let turn = 0; turn < 10; turn++) await settle(); };
const kindsOf = (w) => w.rows().map(({ kind }) => kind);
const node = (message) => ({ method: 'nodeCall', params: [{ message }] });

/**
 * A loopback receiver in place of the relay's RPC route. `faults[extra]({ res, reply })` answers one stage's requests;
 * `reply(status, headers, text)` sends the node's own acceptance unless told otherwise. Returns the received requests.
 */
async function receiver(t, w, faults) {
  const received = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { extra, data } = JSON.parse(body).params[0];
    received.push({ extra, body, headers: req.headers });
    const accepted = extra === 'confirmTx' ? { result: 200, response: { data: { valid: true, transaction: data } } } : nodeTook(data.response.data.transaction);
    const reply = (status = 200, headers = {}, text = JSON.stringify(accepted)) => { res.writeHead(status, headers); res.end(text); };
    if (faults[extra]) faults[extra]({ res, reply });
    else reply();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  w.receive = (init) => networkFetch(`http://127.0.0.1:${server.address().port}/`, init);
  return received;
}

// Another tab can use the wallet: the lane that ended did not keep the wallet lock.
async function checkWalletFree(w) {
  const tab = await w.tab();
  const signed = await tab.request({ method: 'sign', params: ['approve the terms'], effect: { ...w.effectFor('message'), purpose: 'approval',
    approvalRevision: 'revision', approval: () => true, submit: async () => 'accepted' } });
  assert.equal(signed.success, true, JSON.stringify(signed.error));
}

function checkUnknown(w, answer, extra) {
  assert.deepEqual([answer.error?.code, answer.data?.state, answer.data?.hash], ['outcome_unknown', 'unknown', w.signed.hash]);
  assert.equal(kindsOf(w).at(-1), STAGES[extra] + '-unknown');
}

test('a confirmation or broadcast whose receiver resets the connection or answers 502, 503 or 504 is posted once and stays unknown', limited, async (t) => {
  for (const kind of KINDS) for (const extra of Object.keys(STAGES)) for (const failure of ['reset', 502, 503, 504]) {
    const w = await transactionWallet(t, kind);
    const received = await receiver(t, w, { [extra]: ({ res, reply }) => (failure === 'reset' ? res.destroy() : reply(failure, { 'retry-after': '1' }, '<html>')) });
    const count = () => received.filter((request) => request.extra === extra).length;
    let answer;
    const sending = w.send().then((value) => { answer = value; return value; });
    // The wallet's timers run on while it waits, so a retry with a backoff would reach the receiver.
    while (!answer) { await settle(); if (count()) w.clock.advance(100); }
    await sending;
    checkUnknown(w, answer, extra);
    w.clock.advance(60_000);
    await settle();
    assert.equal(count(), 1, `${kind} ${extra} ${failure}`);
    assert.equal((await w.send()).error.code, 'outcome_unknown');
    assert.equal(count(), 1);
    w.restore();
  }
});

test('a request body that no longer holds the signed transaction is refused before it is authenticated or sent', async (t) => {
  for (const kind of KINDS) for (const [extra, transaction] of [['confirmTx', (data) => data], ['broadcastTx', (data) => data.response.data.transaction]]) {
    const w = await transactionWallet(t, kind), post = w.demos._doPost;
    const spent = () => [w.auths.length, w.reads, w.stopReads, w.posts.length, [...clockRows(w)]];
    let before;
    w.demos._doPost = (url, body, headers) => {
      if (body.params[0].extra === extra) {
        body = structuredClone(body);
        transaction(body.params[0].data).content.timestamp += 1;
        before = spent();
      }
      return post(url, body, headers);
    };
    const answer = await w.send(), last = w.rows().at(-1);
    assert.deepEqual([last.kind, last.cause.code], [STAGES[extra] + '-withheld', 'eb_bytes_mismatch']);
    assert.deepEqual(spent(), before);
    if (extra === 'confirmTx') assert.deepEqual([answer.error.code, answer.data.state], ['eb_bytes_mismatch', 'withheld']);
    else assert.deepEqual([answer.error.code, answer.error.cause, answer.data.state], ['outcome_unknown', 'eb_bytes_mismatch', 'unknown']);
    w.restore();
  }
});

test('a body for the other stage is refused, so an open confirmation cannot broadcast', async (t) => {
  const w = await transactionWallet(t, 'pay'), post = w.demos._doPost;
  w.demos._doPost = (url, body, headers) => {
    const { extra, data } = body.params[0];
    return post(url, extra === 'confirmTx' ? { ...body, params: [{ extra: 'broadcastTx', data: { response: { data: { transaction: data } } } }] } : body, headers);
  };
  const answer = await w.send();
  assert.deepEqual([answer.error.code, answer.data.state], ['eb_bytes_mismatch', 'withheld']);
  assert.deepEqual([w.posts, kindsOf(w).at(-1)], [[], 'confirm-withheld']);
});

test('a later clock or replay refusal never turns an unknown payment into an unsent one, and nothing is sent again', async (t) => {
  for (const kind of KINDS) for (const extra of Object.keys(STAGES)) {
    const w = await transactionWallet(t, kind);
    w.reply = (name) => (name === extra ? Response.json({}, { status: 504 }) : undefined);
    checkUnknown(w, await w.send(), extra);
    w.reply = undefined;
    const records = w.rows(), posts = w.posts.length, inputs = w.inputs.length;
    // Refused by this wallet's own clock, then by the relay.
    const rows = clockRows(w), wallet = JSON.stringify(w.demos.getAddress()), last = rows.get(wallet);
    rows.set(wallet, Date.now() + 200_000);
    const clock = await w.send(w.effectFor('next'));
    if (kind === 'pay') assert.deepEqual([clock.error.code, clock.data.state], ['wallet_auth_clock', 'held']);
    else assert.equal(clock.success, false);
    rows.set(wallet, last);
    w.phase = () => Response.json({ error: 'wallet_auth_replayed' }, { status: 409 });
    assert.equal((await w.send(w.effectFor('next'))).success, false);
    for (const restart of [false, true]) {
      if (restart) await w.reload();
      const again = await w.send();
      assert.deepEqual([again.error.code, again.data.state, again.data.hash], ['outcome_unknown', 'unknown', w.signed.hash]);
    }
    assert.deepEqual([w.rows(), w.posts.length, w.inputs.length], [records, posts, inputs]);
    w.restore();
  }
});

test('a signed CREATE is posted at most twice, once to confirm and once to broadcast, with the same bytes and its record saved before each', async (t) => {
  for (const lost of [undefined, 'confirmTx', 'broadcastTx']) {
    const w = await transactionWallet(t, 'create');
    w.reply = (extra) => { if (extra === lost) throw new TypeError('connection reset'); };
    const answer = await w.send(), text = JSON.stringify(w.signed);
    assert.equal(answer.success, lost === undefined);
    assert.deepEqual(w.posts.map(({ extra }) => extra), lost === 'confirmTx' ? ['confirmTx'] : ['confirmTx', 'broadcastTx']);
    for (const { extra, body, rows } of w.posts) {
      const { data } = JSON.parse(body).params[0];
      assert.equal(JSON.stringify(extra === 'confirmTx' ? data : data.response.data.transaction), text);
      const [opening, signed] = rows;
      assert.deepEqual([opening.kind, signed.kind, Buffer.from(signed.bytes).toString(), rows.at(-1).kind], ['signing-started', 'signed', text, STAGES[extra] + '-started']);
    }
    const { issued } = w.posts.at(-1);
    if (lost !== 'confirmTx') assert.deepEqual([issued.stage, issued.hash, JSON.stringify(issued.signedTransaction)], ['broadcast-started', w.signed.hash, text]);
    // The lane is only read from now on: nothing is built, signed or posted again.
    const reached = [w.inputs.length, w.posts.length], history = await w.session.request({ method: 'readEffectHistory', params: [{ lane: w.lane }] });
    assert.equal(history.data.hash, w.signed.hash);
    assert.equal((await w.send()).success, false);
    // A lost broadcast answer holds the wallet's nonce against every other CREATE too.
    if (lost === 'broadcastTx') assert.equal((await w.send(w.effectFor('other'))).error.code, 'outcome_unknown');
    assert.deepEqual([w.inputs.length, w.posts.length], reached);
    w.restore();
  }
});

test('a stop, a lock, a changed authority or a moved connection during authentication signs no more and sends nothing more', limited, async (t) => {
  // Each change with the wallet's code while the timestamp is being saved and after a send's authentication was signed.
  // A locked runtime fails that signature with an error of its own, which has no code: the answer then names no reason.
  const changes = {
    stop: [(w) => { w.stopped = true; }, { timestamp: 'writes_stopped', signature: 'writes_stopped' }],
    lock: [(w) => w.session.lock(), { signature: 'locked' }],
    authority: [(w) => { w.onRead = () => { throw new TypeError('unreachable'); }; }, { timestamp: 'tp1_authority_failed', signature: 'tp1_authority_failed' }],
    connection: [(w) => { w.demos.rpc_url = 'http://127.0.0.2/'; }, { timestamp: 'tp1_local_binding_changed', signature: 'tp1_local_binding_invalid' }],
  };
  // The five authentications of a payment or CREATE, by the request each one is for. The lane opens after the first.
  const steps = [['bind', 'held'], ['signature', 'withheld'], ['confirmTx', 'withheld'], ['claim', 'unknown'], ['broadcastTx', 'unknown']];
  for (const kind of KINDS) for (const [index, [step, state]] of steps.entries()) for (const [name, [change, codes]] of Object.entries(changes)) {
    for (const barrier of STAGES[step] ? ['timestamp', 'signature'] : ['timestamp']) {
      const w = await transactionWallet(t, kind), { open } = w.indexedDB, sign = w.demos.signMessage;
      let reached = 0, reads;
      const reach = () => { if (reached++ === index) { reads = [w.reads, w.stopReads]; change(w); } };
      w.indexedDB.open = (database, version) => { if (barrier === 'timestamp' && database === RPC_AUTH_CLOCK_DB_NAME) reach(); return open(database, version); };
      w.demos.signMessage = async (...args) => {
        const signed = await sign.apply(w.demos, args);
        if (barrier === 'signature') reach();
        return signed;
      };
      const answer = await w.send(), last = w.rows().at(-1), code = codes[barrier], where = [kind, step, name, barrier].join(' ');
      assert.equal(w.auths.length, index + Number(barrier === 'signature'), where);
      assert.deepEqual(w.posts.map(({ extra }) => extra), index < 3 ? [] : ['confirmTx'], where);
      assert.deepEqual([answer.error.code, answer.error.cause, answer.data.state], state === 'unknown' || !code ? ['outcome_unknown', code, 'unknown'] : [code, undefined, state], where);
      assert.equal(answer.data.hash, index < 2 ? undefined : w.signed.hash);
      if (index < 2) assert.deepEqual([last?.kind, w.inputs], [index === 0 ? undefined : 'signing-started', []], where);
      else assert.deepEqual([last.kind, last.cause.code], [index < 3 ? 'confirm-withheld' : 'broadcast-withheld', code ?? 'unknown'], where);
      if (name === 'stop' && index >= 2) assert.deepEqual(answer.data.suspended, { lane: w.lane, kind: last.kind, code });
      // One last authority and stop reading may follow the change, the refusing one included; nothing polls or retries.
      if (name === 'stop' || name === 'authority') assert.deepEqual([w.reads - reads[0], w.stopReads - reads[1]], [1, Number(name === 'stop')], where);
      else assert.ok(w.reads - reads[0] <= 1 && w.stopReads - reads[1] <= 1, where);
      w.restore();
    }
  }
});

test('a refusal inside the transport, which the runtime returns as an answer, withholds the stage with its own code', async (t) => {
  for (const kind of KINDS) for (const extra of Object.keys(STAGES)) {
    const w = await transactionWallet(t, kind), rows = () => clockRows(w);
    // The device clock falls behind the last timestamp once every earlier authentication is done.
    const behind = () => rows().set(JSON.stringify(w.demos.getAddress()), Date.now() + 200_000);
    if (extra === 'confirmTx') w.afterSign = behind;
    else w.phase = (phase) => { if (phase === 'broadcast') behind(); };
    const answer = await w.send(), last = w.rows().at(-1);
    assert.deepEqual([last.kind, last.cause.code], [STAGES[extra] + '-withheld', 'wallet_auth_clock']);
    assert.equal(w.posts.some((post) => post.extra === extra), false);
    if (extra === 'confirmTx') assert.deepEqual([answer.error.code, answer.data.state], ['wallet_auth_clock', 'withheld']);
    else assert.deepEqual([answer.error.code, answer.error.cause, answer.data.state], ['outcome_unknown', 'wallet_auth_clock', 'unknown']);
    w.restore();
  }
});

test('the runtime\'s own authentication gets a placeholder that reaches neither the signer nor a header', async (t) => {
  for (const kind of KINDS) {
    const w = await transactionWallet(t, kind), post = w.demos._doPost, handed = [];
    w.demos._doPost = (url, body, headers) => { handed.push(headers); return post(url, body, headers); };
    assert.equal((await w.send()).success, true);
    assert.equal(handed.length, 2);
    for (const [i, headers] of handed.entries()) {
      assert.match(String(headers.signature), /^(0x)?0{128}$/);
      assert.doesNotMatch(w.posts[i].headers.signature, /^0+$/);
      checkAuthentication(w.demos.getAddress(), w.posts[i].headers);
    }
    assert.deepEqual([w.inputs.length, w.auths.length], [1, 5]);
    // Without a live send step the same digest is not answered at all.
    await assert.rejects(w.demos.crypto.sign('ed25519', new TextEncoder().encode('a'.repeat(64))), { code: 'eb_inner_unarmed' });
    w.restore();
  }
});

test('outside a send step the transport posts no effect, and the runtime\'s other sending methods are refused', async (t) => {
  const w = await transactionWallet(t, 'pay');
  const spent = () => [w.auths.length, w.inputs.length, w.reads, w.stopReads, [...clockRows(w)], w.rows(), globalThis.fetch.mock.callCount()];
  const before = spent();
  const body = (extra) => ({ method: 'execute', params: [{ extra, data: extra === 'confirmTx' ? w.request : { response: { data: { transaction: w.request } } } }] });
  for (const extra of Object.keys(STAGES)) await assert.rejects(w.demos._doPost(w.rpcUrl, body(extra), {}), { code: 'eb_effect_outside_stage' });
  for (const name of ['payAndWait', 'transferAndWait', 'broadcastAndWait', 'store']) assert.throws(() => w.demos[name](w.request), { code: 'eb_inner_unsupported' }, name);
  assert.throws(() => w.demos.storagePrograms.read('stor-1'), { code: 'eb_inner_unsupported' });
  assert.deepEqual(spent(), before);
});

test('a node read is retried within bounds: transient answers back off, a named delay is capped, and all of it ends at thirty seconds', async (t) => {
  const w = await transactionWallet(t, 'pay'), epoch = Date.UTC(2030, 0, 1), good = () => Response.json({ result: 200, response: 1 });
  w.clock.epochNow = () => epoch;
  const html = (status, headers) => new Response('<html>', { status, headers }), json = (status, headers) => Response.json({ result: status }, { status, headers });
  const after = (value) => ({ 'retry-after': value });
  for (const [first, delay] of [[json(502), 250], [html(502), 250], [json(503, after('9')), 8_000], [html(503, after('9')), 8_000],
    [json(503, after(new Date(epoch + 3_000).toUTCString())), 3_000], [json(503, after(new Date(epoch - 60_000).toUTCString())), 250]]) {
    const answers = [first, good()];
    let reads = 0;
    w.receive = () => { reads++; return answers.shift(); };
    const reading = w.demos._doPost(w.rpcUrl, node('getNetworkInfo'), {});
    await idle();
    w.clock.advance(delay - 1);
    await idle();
    assert.equal(reads, 1);
    w.clock.advance(1);
    assert.deepEqual(await reading, { data: { result: 200, response: 1 } });
    assert.equal(reads, 2);
  }
  let reads = 0, failure;
  w.receive = () => { reads++; return json(503, after('8')); };
  const reading = w.demos._doPost(w.rpcUrl, node('getNetworkInfo'), {}).catch((error) => { failure = error.code; });
  for (let second = 0; second < 30; second++) { assert.equal(failure, undefined); await idle(); w.clock.advance(1_000); }
  await reading;
  assert.deepEqual([failure, reads], ['bounded_timeout', 4]);
  // Five attempts at most, and no retry of an answer that is not transient.
  for (const [status, attempts] of [[502, 5], [500, 1]]) {
    reads = 0;
    failure = undefined;
    w.receive = () => { reads++; return json(status); };
    const ended = w.demos._doPost(w.rpcUrl, node('getNetworkInfo'), {}).catch((error) => { failure = error.code; });
    while (!failure) { await idle(); w.clock.advance(250); }
    await ended;
    assert.deepEqual([failure, reads], ['bounded_status', attempts]);
  }
});

// Replies that cannot be read as an answer, and the code the lane saves for each.
const NEVER_ENDING = {
  'no headers': () => {},
  'an unfinished body': ({ res }) => { res.writeHead(200); res.write('{"result":'); },
  'an answer after the deadline': (request) => { request.res.late = request.reply; },
};
const UNREADABLE = {
  'too many bytes': ['bounded_too_large', ({ reply }, max) => reply(200, {}, ' '.repeat(max + 1))],
  'malformed JSON': ['bounded_malformed', ({ reply }) => reply(200, {}, '{"result":')],
  'a list of 1,025 entries': ['bounded_shape', ({ reply }) => reply(200, {}, JSON.stringify({ result: 200, response: { data: { valid: true, transaction: { hash: 'a', content: { gcr_edits: Array(1_025).fill(0) } } } } }))],
  'result 500': ['bounded_shape', ({ reply }) => reply(200, {}, '{"result":500,"response":{"data":{"valid":false}}}')],
  'no result': ['bounded_shape', ({ reply }) => reply(200, {}, '{"response":"accepted"}')],
};

test('a send whose answer never ends is given up after ten seconds, stays unknown and frees the wallet', limited, async (t) => {
  for (const kind of KINDS) for (const extra of Object.keys(STAGES)) for (const [name, fault] of [...Object.entries(NEVER_ENDING), ['slow chunks', ({ res }) => { res.writeHead(200); res.write(' '); }]]) {
    const w = await transactionWallet(t, kind);
    let request, answer;
    const received = await receiver(t, w, { [extra]: (incoming) => { request = incoming; fault(incoming); } });
    const sending = w.send().then((value) => { answer = value; return value; });
    await until(t, () => request, sending, extra);
    w.clock.advance(5_000);
    if (name === 'slow chunks') request.res.write(' ');
    w.clock.advance(4_999);
    await settle();
    assert.equal(answer, undefined, name);
    w.clock.advance(1);
    await within(sending, `${kind} ${extra}: the send is still open after ten seconds, with ${name}`);
    checkUnknown(w, answer, extra);
    const records = w.rows();
    assert.equal(records.at(-1).cause.code, 'bounded_timeout');
    request.res.late?.();
    await checkWalletFree(w);
    assert.deepEqual(w.rows(), records, 'a late answer changes nothing');
    assert.equal(received.filter((sent) => sent.extra === extra).length, 1);
    w.restore();
  }
});

test('a send whose answer is too large, malformed, oversized in a list or not an answer stays unknown after one request', limited, async (t) => {
  for (const kind of KINDS) for (const extra of Object.keys(STAGES)) for (const [name, [code, fault]] of Object.entries(UNREADABLE)) {
    const w = await transactionWallet(t, kind), max = kind === 'create' ? AGREEMENT_CREATE_JOURNAL_MAX_BYTES : EFFECT_REPLY_MAX_BYTES;
    const received = await receiver(t, w, { [extra]: (request) => fault(request, max) });
    checkUnknown(w, await w.send(), extra);
    assert.equal(w.rows().at(-1).cause.code, code, name);
    assert.equal(received.filter((request) => request.extra === extra).length, 1);
    await checkWalletFree(w);
    w.restore();
  }
});

test('a broadcast reply that omits or mismatches the sent hash stays unknown as bounded_shape, and a matching reply is accepted', limited, async (t) => {
  const other = 'b'.repeat(64);
  for (const kind of KINDS) {
    for (const [label, body] of [['bare result 200', { result: 200 }], ['other hash', { result: 200, response: { hash: other } }]]) {
      const w = await transactionWallet(t, kind);
      const received = await receiver(t, w, { broadcastTx: ({ reply }) => reply(200, {}, JSON.stringify(body)) });
      const answer = await w.send();
      checkUnknown(w, answer, 'broadcastTx');
      assert.equal(w.rows().at(-1).cause.code, 'bounded_shape', `${kind} ${label}`);
      assert.equal(received.filter((request) => request.extra === 'broadcastTx').length, 1, `${kind} ${label}`);
      assert.equal(w.inputs.length, 1, `${kind} ${label}`);
      assert.equal((await w.send()).error.code, 'outcome_unknown', `${kind} ${label}`);
      assert.equal(received.filter((request) => request.extra === 'broadcastTx').length, 1, `${kind} ${label}`);
      assert.equal(w.inputs.length, 1, `${kind} ${label}`);
      await checkWalletFree(w);
      w.restore();
    }
    const w = await transactionWallet(t, kind);
    const received = await receiver(t, w, {});
    const answer = await w.send();
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    assert.equal(answer.data.status, 'broadcast_accepted');
    assert.equal(received.filter((request) => request.extra === 'broadcastTx').length, 1);
    w.restore();
  }
});

test('the reply to the largest Agreement CREATE the wallet supports is read whole, and an ordinary one fits the relay\'s request limit', limited, async (t) => {
  for (const largest of [true, false]) {
    const w = await transactionWallet(t, 'create', { largest });
    let reply;
    const received = await receiver(t, w, { confirmTx: ({ reply: send }) => {
      // The node's whole confirmation envelope around the signed transaction.
      const { data: transaction } = JSON.parse(received[0].body).params[0];
      reply = JSON.stringify({ result: 200, response: { data: { valid: true, message: 'accepted', gas_operation: null, transaction }, signature: { type: 'ed25519', data: 'a'.repeat(128) }, rpc_public_key: 'a'.repeat(64) }, require_reply: false, extra: null });
      send(200, {}, reply);
    } });
    const answer = await w.send();
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    const [confirmTx, broadcastTx] = received.map(({ body }) => Buffer.byteLength(body)), replyBytes = Buffer.byteLength(reply);
    t.diagnostic(`${largest ? 'largest' : 'ordinary'} CREATE: confirmTx ${confirmTx}, broadcastTx ${broadcastTx}, reply ${replyBytes}, margin ${AGREEMENT_CREATE_JOURNAL_MAX_BYTES - replyBytes} bytes`);
    assert.deepEqual([received.length, replyBytes <= AGREEMENT_CREATE_JOURNAL_MAX_BYTES], [2, true]);
    if (largest) assert.ok(replyBytes > EFFECT_REPLY_MAX_BYTES);
    else assert.ok(confirmTx <= 65_536 && broadcastTx <= 65_536);
    w.restore();
  }
});

test('every binding call of a payment or CREATE is bounded in time and size, refuses redirects and carries relay access', async (t) => {
  const outcome = { bind: ['network_binding_unavailable', undefined, 'held'], signature: ['network_binding_unavailable', undefined, 'withheld'], broadcast: ['outcome_unknown', 'network_binding_unavailable', 'unknown'] };
  for (const kind of KINDS) for (const phase of ['bind', 'signature', 'broadcast', 'release']) for (const fault of ['stalled', 'oversized']) {
    const w = await transactionWallet(t, kind), inits = {};
    const capability = 'test-relay-'.padEnd(43, 'a'), leaseId = 'ab'.repeat(16);
    w.session.setRelayAccess(capability);
    w.phase = (name, init) => {
      inits[name] = init;
      if (name !== phase) return { binding: w.observe(), leaseId };
      // The large answer is a complete, correct one, so only its size can refuse it.
      return fault === 'stalled' ? new Promise(() => {}) : { binding: w.observe(), leaseId, padding: ' '.repeat(BINDING_MAX_BYTES) };
    };
    let answer;
    const sending = w.send().then((value) => { answer = value; return value; });
    if (fault === 'stalled') {
      await until(t, () => inits[phase], sending, phase);
      w.clock.advance(9_999);
      await settle();
      assert.equal(answer, undefined);
      w.clock.advance(1);
    }
    await within(sending, `${kind} ${phase}: the binding call is still open after ten seconds`);
    if (phase === 'release') assert.equal(answer.success, true, 'a lost release cannot change the payment\'s result');
    else assert.deepEqual([answer.error?.code, answer.error?.cause, answer.data.state], outcome[phase], `${kind} ${phase} ${fault}`);
    assert.equal(w.events.filter((event) => event === phase).length, 1);
    for (const [name, { redirect, credentials, headers }] of Object.entries(inits)) {
      assert.deepEqual([redirect, credentials, headers['x-dacs-relay-access']], ['error', 'same-origin', capability]);
      if (name === 'release') assert.equal(headers.identity, undefined);
      else checkAuthentication(w.demos.getAddress(), headers);
    }
    w.restore();
  }
});

test('a binding answer is accepted by its status alone, from 200 to 299', async (t) => {
  for (const kind of KINDS) for (const [status, sent] of [[299, true], [300, false]]) {
    const w = await transactionWallet(t, kind);
    w.phase = () => Response.json({ binding: w.observe(), leaseId: 'lease' }, { status });
    assert.equal((await w.send()).success, sent);
    w.restore();
  }
});

test('the wallet sends nothing to an address that is not its approved relay', async (t) => {
  const path = '/portal/api/devnet-native-wallet-rpc', other = 'http://127.0.0.2' + path;
  const w = await transactionWallet(t, 'pay');
  w.session.setRelayAccess('test relay');
  w.receive = () => Response.json({ result: 200, response: 1 });
  const calls = () => globalThis.fetch.mock.callCount(), read = (url) => w.demos._doPost(url, node('getNetworkInfo'), {});
  const before = calls();
  for (const url of [other, 'http://127.0.0.1:8081' + path, 'https://127.0.0.1' + path, 'http://127.0.0.1@127.0.0.2' + path, null, undefined, '', path]) {
    await assert.rejects(within(read(url)), { code: 'tp1_local_binding_invalid' }, String(url));
  }
  assert.equal(calls(), before);
  assert.deepEqual(await read(w.rpcUrl), { data: { result: 200, response: 1 } });
  // The approved address is the one the session opened with, whatever the runtime holds now.
  w.demos.rpc_url = other;
  await assert.rejects(read(w.demos.rpc_url), { code: 'tp1_local_binding_invalid' });
  assert.equal(calls(), before + 1);
  assert.deepEqual(await read(w.rpcUrl), { data: { result: 200, response: 1 } });

  const post = () => {}, options = { transportRpcUrl: w.rpcUrl, pin: { relayHeaders: () => ({}) } };
  for (const transportRpcUrl of [undefined, '', path, 'data:text/plain,relay']) {
    const demos = { _doPost: post };
    assert.throws(() => installEffectTransport(demos, { ...options, transportRpcUrl }), TypeError);
    assert.deepEqual(demos, { _doPost: post });
  }
  const demos = { _doPost: post };
  installEffectTransport(demos, options);
  options.transportRpcUrl = other;
  await assert.rejects(demos._doPost(other, node('getNetworkInfo'), {}), { code: 'tp1_local_binding_invalid' });
});

test('a connection moved just before a confirmation or broadcast withholds it: no request, timestamp, signature or read follows', async (t) => {
  for (const kind of KINDS) for (const extra of Object.keys(STAGES)) {
    let w, before;
    const spent = () => [w.auths.length, w.reads, w.stopReads, [...clockRows(w)], w.posts.length];
    const move = (demos, stage) => { if (stage === extra) { demos.rpc_url = 'http://127.0.0.2/'; before = spent(); } };
    w = await transactionWallet(t, kind, { extend: (Runtime) => class extends Runtime {
      async confirm(tx) { move(this, 'confirmTx'); return super.confirm(tx); }
      async broadcast(validity) { move(this, 'broadcastTx'); return super.broadcast(validity); }
    } });
    const answer = await w.send(), last = w.rows().at(-1);
    assert.deepEqual(spent(), before, `${kind} ${extra}`);
    assert.deepEqual([last.kind, last.cause.code], [STAGES[extra] + '-withheld', 'tp1_local_binding_invalid']);
    assert.equal(answer.data.hash, w.signed.hash);
    w.restore();
  }
});

test('a session that cannot install its signer is dropped, and the wallet stays locked', async (t) => {
  let session;
  const w = await transactionWallet(t, 'pay', { open: (options) => session = createSdkWalletSession(options) });
  const Runtime = w.Runtime;
  w.Runtime = class extends Runtime { async connectWallet(...args) { await super.connectWallet(...args); this.crypto.sign = undefined; } };
  const before = globalThis.fetch.mock.callCount();
  await assert.rejects(w.tab(), TypeError);
  assert.equal((await session.request({ method: 'sign', params: ['approve'], effect: w.effect })).error.code, 'locked');
  assert.equal((await session.request({ method: 'sendTransaction', params: [w.request], effect: w.effect })).error.code, 'locked');
  assert.equal(globalThis.fetch.mock.callCount(), before);
});
