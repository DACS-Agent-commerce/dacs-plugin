/**
 * A payment is reported successful only after its execution is read back. Inclusion is a location hint.
 * The stored transaction (getTxByHash: hash, blockNumber, status) is the evidence, matched to the requested hash,
 * the inclusion block and, for a prepared operation, its approved sender, recipient, amount, nonce, data and fee.
 * The real DemosChain.getTx and DemosWallet.broadcast run over a recording double of the SDK; the broadcast
 * execution read runs over a fetch double, because it posts to the configured RPC itself. No network.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { DemosChain, type PreparedTx } from '../../src/chain.js';
import { readExecutionRpc } from '../../src/execution_read.js';
import { SecretGuard } from '../../src/secrets.js';
import { verifyArtifact, verifyTxRefs, type Check } from '../../src/dacs/verify.js';
import { ADDR_B, MNEMONIC, harness } from '../helpers.js';
import { RPC_URL, chunkedBody, delayedBody, httpReply, mockExecutionRpc, rpcBody, settle, stalled, stalledBody } from '../execution-rpc.js';

const HASH = 'ab'.repeat(32);
const BLOCK = 7;
const FROM = '0x' + '11'.repeat(32);
const DATA = ['native', { nativeOperation: 'send', args: [ADDR_B, '5'] }];
const FEE = { network_fee: '1', rpc_fee: '1', additional_fee: '0' };

const included = { state: 'included', blockNumber: BLOCK };
const content = { type: 'native', from: FROM, to: ADDR_B, amount: '5', nonce: 4, data: DATA, transaction_fee: FEE, gcr_edits: [] };
const stored = (over: Record<string, unknown> = {}) => ({ hash: HASH, blockNumber: BLOCK, status: 'confirmed', content, ...over });
const storedWith = (c: Record<string, unknown>) => stored({ content: { ...content, ...c } });

const prepared: PreparedTx = {
  hash: HASH,
  valid: true,
  message: 'ok',
  feeOs: 2n,
  referenceBlock: 1,
  content: { type: 'native', from: FROM, to: ADDR_B, amountOs: 5n, nonce: '4', data: DATA },
  opaque: { validity: true },
};

// ---------------------------------------------------------------------------
// DemosChain.getTx (receipt checks and demos_tx_get)

function chainReading(status: unknown, tx: () => Promise<unknown>, expectedHash = HASH) {
  const calls = { status: 0, tx: 0, send: 0 };
  const c = new DemosChain('http://127.0.0.1:1', new SecretGuard());
  (c as any).demos = {
    getNetworkInfo: async () => ({ forks: { osDenomination: { activated: true } } }),
    nodeCall: async (method: string, args: unknown) => {
      assert.deepEqual(args, { hash: expectedHash });
      if (method === 'getTxByHash') { calls.tx++; return tx(); }
      assert.equal(method, 'getTransactionStatus');
      calls.status++;
      return status;
    },
    broadcast: async () => { calls.send++; },
    confirm: async () => { calls.send++; },
  };
  return { chain: c, calls };
}
const reading = (status: unknown, tx: unknown, hash = HASH) => chainReading(status, async () => tx, hash);

test('getTx: included whose execution failed is failed, never success', async () => {
  const { chain, calls } = reading(included, stored({ status: 'failed' }));
  const r = await chain.getTx(HASH);
  assert.equal(r.state, 'failed');
  assert.equal(r.executed, false);
  assert.equal(calls.send, 0);
});

for (const [name, tx] of [
  ['no stored transaction', null],
  ['stored status absent', stored({ status: undefined })],
  ['stored status still pending', stored({ status: 'pending' })],
  ['a non-object answer', 'error'],
  ['another hash', stored({ hash: 'cd'.repeat(32) })],
  ['another block', stored({ blockNumber: BLOCK + 1 })],
  ['no block', stored({ blockNumber: null })],
] as const) {
  test(`getTx: included with execution evidence ${name} stays pending`, async () => {
    const { chain, calls } = reading(included, tx);
    const r = await chain.getTx(HASH);
    assert.equal(r.state, 'pending');
    assert.equal(r.executed, false);
    assert.match(r.detail ?? '', /execution not established/);
    assert.equal(calls.send, 0);
  });
}

test('getTx: included without a block number in the status stays pending', async () => {
  const r = await reading({ state: 'included' }, stored()).chain.getTx(HASH);
  assert.equal(r.state, 'pending');
});

test('getTx: executed and matching is success, unchanged', async () => {
  const r = await reading(included, stored()).chain.getTx(HASH);
  assert.equal(r.state, 'included');
  assert.equal(r.blockNumber, BLOCK);
  assert.equal(r.content?.amount, '5');
});

test('getTx: executed is set only for established execution', async () => {
  assert.equal((await reading(included, stored()).chain.getTx(HASH)).executed, true);
  assert.equal((await reading(included, null).chain.getTx(HASH)).executed, false);
});

test('getTx: an execution read error is pending with a bounded cause', async () => {
  const { chain, calls } = chainReading(included, async () => { throw new Error('socket hang up '.repeat(100)); });
  const r = await chain.getTx(HASH);
  assert.equal(r.state, 'pending');
  assert.equal(r.executed, false);
  assert.match(r.detail ?? '', /execution read failed/);
  assert.ok((r.detail ?? '').length < 400);
  assert.equal(calls.send, 0);
});

test('getTx: an oversized execution answer is refused and stays pending', async () => {
  const big = stored({ content: { ...content, gcr_edits: [], pad: 'x'.repeat(1024 * 1024 + 1) } });
  const r = await reading(included, big).chain.getTx(HASH);
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /size cap/);
});

test('getTx: an execution read that never answers ends at the shared deadline as pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { chain, calls } = chainReading(included, () => new Promise(() => {}));
  const { value: r, elapsedMs } = await settle(t, chain.getTx(HASH));
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /timed out|deadline/);
  assert.ok(elapsedMs <= 11_000, `ended at ${elapsedMs} ms, the deadline is 10 s`);
  assert.equal(calls.tx, 1);
  assert.equal(calls.send, 0);
});

// ---------------------------------------------------------------------------
// DemosWallet.broadcast: the real wallet; its status poll over an SDK double, its execution read over a fetch double

function sdk(t: TestContext, status: () => Promise<unknown>, accepted: boolean) {
  const calls = { status: 0, send: 0, confirm: 0 };
  t.mock.method(Demos.prototype, 'connect', async () => true);
  t.mock.method(Demos.prototype, 'connectWallet', async function (this: any) {
    this.crypto = { getIdentity: async () => ({ privateKey: new Uint8Array(32).fill(5) }) };
    return true;
  });
  t.mock.method(Demos.prototype, 'getAddress', () => FROM);
  t.mock.method(Demos.prototype, 'getNetworkInfo', async () => ({ forks: { osDenomination: { activated: true } } }));
  t.mock.method(Demos.prototype, 'confirm', async () => { calls.confirm++; return {}; });
  t.mock.method(Demos.prototype, 'broadcast', async () => { calls.send++; return { result: accepted ? 200 : 500 }; });
  t.mock.method(Demos.prototype, 'nodeCall', async (name: string) => {
    assert.equal(name, 'getTransactionStatus');
    calls.status++;
    return status();
  });
  t.mock.method(Demos.prototype, 'getTxByHash', async () => { throw new Error('the broadcast execution read must not go through the SDK'); });
  return calls;
}

type Reply = (signal: AbortSignal, n: number) => Promise<Response>;
/** Every execution read is answered with this stored transaction (or null) in the node's reply envelope. */
const answer = (tx: unknown): Reply => async () => httpReply(rpcBody(tx));

async function broadcastWith(t: TestContext, status: () => Promise<unknown>, reply: Reply, accepted = true, guard = new SecretGuard()) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const calls = sdk(t, status, accepted);
  const rpc = mockExecutionRpc(t, reply);
  const wallet = await new DemosChain(RPC_URL, guard).openWallet(MNEMONIC);
  const startedAt = Date.now();
  const { value, elapsedMs } = await settle(t, wallet.broadcast(prepared));
  return { r: value, calls, rpc, elapsedMs, startedAt };
}

test('broadcast wait: included with no execution read is never success', async (t) => {
  const { r, calls, rpc } = await broadcastWith(t, async () => included, answer(null));
  assert.equal(r.state, 'pending');
  assert.ok(rpc.calls >= 1, 'the execution was read for the same hash');
  assert.match(r.detail ?? '', /execution not established/);
  assert.match(r.detail ?? '', /do not resubmit/);
  assert.equal(calls.send, 1, 'sent once by the wallet, never again');
  assert.equal(calls.confirm, 0);
});

test('broadcast wait: included whose execution failed is failed', async (t) => {
  const { r, calls } = await broadcastWith(t, async () => included, answer(stored({ status: 'failed' })));
  assert.equal(r.state, 'failed');
  assert.equal(r.txHash, HASH);
  assert.equal(calls.send, 1);
});

test('broadcast wait: a failed status without a block stays pending', async (t) => {
  const { r, calls, rpc, elapsedMs } = await broadcastWith(t, async () => ({ state: 'failed' }), answer(stored({ status: 'failed' })));
  assert.ok(elapsedMs <= 62_000, `ended at ${elapsedMs} ms, the limit is 60 s`);
  assert.match(r.detail ?? '', /inclusion not observed within 60s/);
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /do not resubmit/);
  assert.equal(rpc.calls, 0);
  assert.equal(calls.send, 1);
});

for (const [name, tx, expected] of [
  ['matching failure', stored({ status: 'failed' }), 'failed'],
  ['different recipient', stored({ status: 'failed', content: { ...content, to: FROM } }), 'pending'],
  ['conflicting execution', stored(), 'pending'],
] as const) {
  test(`broadcast wait: failed status with a block and ${name} gives ${expected}`, async (t) => {
    const { r, calls, rpc } = await broadcastWith(t, async () => ({ state: 'failed', blockNumber: BLOCK }), answer(tx));
    assert.equal(r.state, expected);
    assert.ok(rpc.calls >= 1);
    assert.equal(calls.send, 1);
    assert.equal(calls.confirm, 0);
    if (expected === 'pending') assert.match(r.detail ?? '', /do not resubmit/);
  });
}

for (const [name, tx, cause] of [
  ['an unknown stored status', stored({ status: 'awaiting review' }), 'stored status is neither confirmed nor failed'],
  ['another stored hash', stored({ hash: 'cd'.repeat(32) }), 'stored hash differs from the requested hash'],
  ['another stored block', stored({ blockNumber: BLOCK + 1 }), 'stored block differs from the reported block'],
] as const) {
  test(`getTx: included with ${name} gives a fixed pending cause`, async () => {
    const { chain, calls } = reading(included, tx);
    const r = await chain.getTx(HASH);
    assert.equal(r.hash, HASH);
    assert.equal(r.state, 'pending');
    assert.equal(r.executed, false);
    assert.ok(r.detail?.endsWith(`execution not established (${cause})`));
    assert.deepEqual(calls, { status: 1, tx: 1, send: 0 });
  });

  for (const state of ['failed', 'included']) {
    test(`broadcast wait: ${state} with ${name} gives a fixed pending detail`, async (t) => {
      const { r, calls, rpc } = await broadcastWith(t, async () => ({ state, blockNumber: BLOCK }), answer(tx));
      assert.deepEqual(r, {
        txHash: HASH,
        state: 'pending',
        detail: `execution not established (${cause}) — check with demos_tx_get, do not resubmit`,
      });
      assert.ok(rpc.calls >= 1);
      assert.equal(calls.send, 1);
      assert.equal(calls.confirm, 0);
    });
  }
}

test('broadcast wait: executed and matching is success, unchanged', async (t) => {
  const { r, calls } = await broadcastWith(t, async () => included, answer(stored()));
  assert.deepEqual(r, { txHash: HASH, state: 'included', blockNumber: BLOCK });
  assert.equal(calls.send, 1);
  assert.equal(calls.confirm, 0);
});

test('broadcast wait: the execution read is one getTxByHash nodeCall to the configured RPC, never an SDK call', async (t) => {
  const { r, calls, rpc } = await broadcastWith(t, async () => included, answer(stored()));
  assert.equal(r.state, 'included', 'the SDK getTxByHash throws, so only the fetch route can read');
  assert.equal(rpc.calls, 1);
  const [request] = rpc.requests;
  assert.equal(request?.url, RPC_URL);
  assert.equal(request?.init.method, 'POST');
  assert.equal(request?.init.redirect, 'manual');
  assert.deepEqual(JSON.parse(String(request?.init.body)), { method: 'nodeCall', params: [{ type: 'nodeCall', message: 'getTxByHash', data: { hash: HASH } }] });
  assert.equal(calls.send, 1);
  assert.equal(calls.confirm, 0);
});

test('broadcast wait: execution that appears on a later poll is still success', async (t) => {
  const { r, calls, rpc } = await broadcastWith(t, async () => included, async (_signal, n) => httpReply(rpcBody(n < 2 ? null : stored())));
  assert.equal(r.state, 'included');
  assert.equal(rpc.calls, 3);
  assert.equal(calls.send, 1);
});

test('broadcast wait: each finished execution read is closed before the next poll reads again', async (t) => {
  const { rpc } = await broadcastWith(t, async () => included, async (_signal, n) => httpReply(rpcBody(n < 2 ? null : stored())));
  assert.equal(rpc.aborts.length, rpc.calls, 'every request was aborted after its answer was read');
  assert.equal(rpc.maxInFlight, 1);
});

for (const [name, tx] of [
  ['another hash', stored({ hash: 'cd'.repeat(32) })],
  ['another block', stored({ blockNumber: BLOCK + 1 })],
  ['another amount', storedWith({ amount: '6' })],
  ['another recipient', storedWith({ to: FROM })],
  ['another sender', storedWith({ from: ADDR_B })],
  ['another nonce', storedWith({ nonce: 5 })],
  ['another type', storedWith({ type: 'identity' })],
  ['another fee', storedWith({ transaction_fee: { ...FEE, rpc_fee: '2' } })],
  ['no fee', storedWith({ transaction_fee: undefined })],
  ['other data', storedWith({ data: ['native', { nativeOperation: 'send', args: [ADDR_B, '6'] }] })],
  ['no data', storedWith({ data: undefined })],
  ['no content', stored({ content: undefined })],
  ['more edits than the collection limit', storedWith({ gcr_edits: new Array(257).fill({ type: 'balance' }) })],
] as const) {
  test(`broadcast wait: included with execution evidence for ${name} is never success`, async (t) => {
    const { r, calls } = await broadcastWith(t, async () => included, answer(tx));
    assert.notEqual(r.state, 'included');
    assert.equal(r.state, 'pending');
    assert.equal(calls.send, 1);
  });
}

test('broadcast wait: the same data in another key order still matches', async (t) => {
  const reordered = storedWith({ data: ['native', { args: [ADDR_B, '5'], nativeOperation: 'send' }] });
  const { r } = await broadcastWith(t, async () => included, answer(reordered));
  assert.equal(r.state, 'included');
});

test('broadcast wait: an execution read that never answers is aborted at each poll window and ends pending at the deadline', async (t) => {
  const { r, calls, rpc, elapsedMs } = await broadcastWith(t, async () => included, stalled);
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /execution read failed/);
  assert.ok(elapsedMs <= 62_000, `ended at ${elapsedMs} ms, the deadline is 60 s`);
  assert.ok(rpc.calls >= 1 && rpc.calls <= 5, `${rpc.calls} reads: at most one per poll`);
  assert.equal(rpc.maxInFlight, 1, 'a hung read is never stacked');
  assert.equal(rpc.aborts.length, rpc.calls, 'every hung read was aborted');
  assert.equal(calls.send, 1);
});

test('broadcast wait: the status read and the execution read share one ten-second window', async (t) => {
  let polls = 0;
  const status = () => (polls++ === 0 ? new Promise((resolve) => setTimeout(() => resolve(included), 8_000)) : Promise.resolve(included));
  // the first reply's body would arrive 3 s after its request: 1 s after the window shared with the 8 s status read
  const first: Reply = async (signal, n) => (n === 0 ? httpReply(delayedBody(rpcBody(stored()), 3_000, signal)) : stalled());
  const { r, calls, rpc, startedAt } = await broadcastWith(t, status, first);
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /execution read failed/);
  const abortedAfter = (rpc.aborts[0]?.atMs ?? Infinity) - startedAt;
  assert.ok(abortedAfter >= 11_000 && abortedAfter <= 13_000, `the first read was aborted ${abortedAfter} ms after the send`);
  assert.equal(rpc.maxInFlight, 1);
  assert.equal(calls.send, 1);
  assert.equal(calls.confirm, 0);
});

for (const late of ['confirmed', 'failed', 'failed status']) {
  test(`broadcast wait: a late ${late} reply cannot settle the first poll`, async (t) => {
    let polls = 0;
    const status = async () => {
      if (++polls === 1) {
        if (late === 'failed status') {
          t.mock.timers.setTime(Date.now() + 10_001);
          return { state: 'failed' };
        }
        t.mock.timers.setTime(Date.now() + 9_950);
      }
      return included;
    };
    const { r, calls, rpc } = await broadcastWith(t, status, async () => {
      if (polls > 1) return httpReply(rpcBody(stored()));
      // The final KiB of a buffered reply arrives just outside the shared window,
      // while the read promises are still completing ahead of the timer callback.
      const bytes = Buffer.from(rpcBody(stored({ status: late })).padStart(1_048_576));
      let offset = 0;
      return httpReply(new ReadableStream({
        pull(controller) {
          if (offset === bytes.length) return controller.close();
          if (offset === bytes.length - 1024) t.mock.timers.setTime(Date.now() + 51);
          controller.enqueue(bytes.subarray(offset, offset + 16));
          offset += 16;
        },
      }, { highWaterMark: 0 }));
    });
    assert.equal(r.state, 'included');
    assert.deepEqual(calls, { status: 2, send: 1, confirm: 0 });
    assert.equal(rpc.calls, late === 'failed status' ? 1 : 2);
  });
}

for (const { accepted, ends } of [
  { accepted: true, ends: [12, 24, 36, 48, 60] },
  { accepted: true, ends: [2, 14, 26, 38, 50, 60] },
  { accepted: false, ends: [12, 20] },
]) {
  for (const status of ['confirmed', 'failed']) {
    test(`broadcast wait: ${status} replies at the cutoff stay pending (polls ending at ${ends} s)`, async (t) => {
      const { r, calls, rpc, startedAt } = await broadcastWith(t, async () => included, async (_, n) => {
        // A quick first miss shifts the last window so the 60 s wait clips it.
        if (n === 0 && ends[0] === 2) return httpReply(rpcBody(null));
        t.mock.timers.setTime(ends[n] * 1000);
        return httpReply(rpcBody(stored({ status })));
      }, accepted);
      assert.equal(r.state, 'pending');
      assert.match(r.detail ?? '', /execution read failed: read timed out.*do not resubmit/);
      assert.deepEqual(rpc.aborts.map(a => a.atMs - startedAt), ends.map(s => s * 1000));
      assert.deepEqual(calls, { status: ends.length, send: 1, confirm: 0 });
    });
  }
}

test("broadcast wait: a poll's read window never ends after the outer wait", async (t) => {
  const { r, calls, rpc, elapsedMs } = await broadcastWith(t, () => new Promise(() => {}), answer(stored()), false);
  assert.equal(calls.status, 2, 'one status read per poll window: 2-12 s, then 14-20 s');
  assert.ok(elapsedMs <= 21_000, `ended at ${elapsedMs} ms, the outer wait is 20 s`);
  assert.equal(r.state, 'pending');
  assert.equal(rpc.calls, 0);
  assert.equal(calls.send, 1);
});

// ---------------------------------------------------------------------------
// Reads that fail or never answer: each poll ends its own reads, the wait ends at the outer deadline as pending

test(
  'broadcast wait: a status read that never answers ends at the deadline as pending',
  async (t) => {
    const { r, calls, rpc, elapsedMs } = await broadcastWith(t, () => new Promise(() => {}), answer(stored()));
    assert.equal(r.state, 'pending');
    assert.match(r.detail ?? '', /inclusion not observed within 60s/);
    assert.ok(elapsedMs >= 60_000 && elapsedMs <= 62_000, `ended at ${elapsedMs} ms, the outer wait is 60 s`);
    assert.equal(calls.status, 5, 'each poll window ends its own status read: 2-12, 14-24, 26-36, 38-48 and 50-60 s');
    assert.equal(rpc.calls, 0, 'no execution read without inclusion');
    assert.equal(calls.send, 1);
    assert.equal(calls.confirm, 0);
  },
);

const REDACTED_PHRASE = 'phrase the output guard must hide';

test(
  'broadcast wait: a failing execution read ends pending at the shared deadline, with nothing sent again',
  async (t) => {
    const guard = new SecretGuard();
    guard.register(REDACTED_PHRASE);
    const unavailable: Reply = async () => {
      throw new Error(`node unavailable near ${REDACTED_PHRASE}; ${'try again later, '.repeat(20)}`);
    };
    const { r, calls, rpc, elapsedMs } = await broadcastWith(t, async () => included, unavailable, true, guard);
    assert.equal(r.state, 'pending');
    assert.ok(elapsedMs >= 60_000 && elapsedMs <= 62_000, `ended at ${elapsedMs} ms, the outer wait is 60 s`);
    const cause = /\(execution read failed: (.*)\) — check with demos_tx_get, do not resubmit$/.exec(r.detail ?? '')?.[1];
    assert.ok(cause !== undefined, `the detail names the failed read: ${r.detail}`);
    assert.match(cause, /^node unavailable near \[REDACTED\]; try again later/, 'the request error is the cause');
    assert.ok(cause.length <= 120, `the cause is bounded: ${cause.length} characters`);
    assert.ok(!(r.detail ?? '').includes(REDACTED_PHRASE), 'a registered secret never reaches the detail');
    assert.ok(rpc.calls >= 1, 'the execution read went to the configured RPC');
    assert.equal(rpc.maxInFlight, 1);
    assert.equal(calls.send, 1);
    assert.equal(calls.confirm, 0);
  },
);

// ---------------------------------------------------------------------------
// The execution read's own bounds, through the real broadcast

/** The node's reply for the stored transaction, padded to exactly `bytes` bytes of JSON. */
function replyOfBytes(bytes: number): string {
  const unpadded = rpcBody({ ...stored(), pad: '' }).length;
  return rpcBody({ ...stored(), pad: 'x'.repeat(bytes - unpadded) });
}

test('broadcast wait: a streamed reply of exactly 1,048,576 bytes is read and reaches included', async (t) => {
  const body = replyOfBytes(1_048_576);
  assert.equal(Buffer.byteLength(body), 1_048_576);
  const { r, calls } = await broadcastWith(t, async () => included, async () => httpReply(chunkedBody(body)));
  assert.equal(r.state, 'included');
  assert.equal(calls.send, 1);
});

test('broadcast wait: a streamed reply of 1,048,577 bytes is refused at the byte cap and stays pending', async (t) => {
  const { r, calls } = await broadcastWith(t, async () => included, async () => httpReply(chunkedBody(replyOfBytes(1_048_577))));
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /execution read failed: .*size cap/);
  assert.equal(calls.send, 1);
  assert.equal(calls.confirm, 0);
});

test('broadcast wait: a reply that declares more than 1,048,576 bytes is refused without reading its body', async (t) => {
  const pulls = { count: 0 };
  const declared: Reply = async () => httpReply(chunkedBody(replyOfBytes(1_048_577), 65_536, pulls), { headers: { 'content-length': '1048577' } });
  const { r, calls } = await broadcastWith(t, async () => included, declared);
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /execution read failed: .*size cap/);
  assert.equal(pulls.count, 0, 'no body read');
  assert.equal(calls.send, 1);
});

test('broadcast wait: a reply whose body stalls is aborted at its poll window and stays pending', async (t) => {
  const { r, calls, rpc } = await broadcastWith(t, async () => included, async (signal) => httpReply(stalledBody(signal)));
  assert.equal(r.state, 'pending');
  assert.match(r.detail ?? '', /execution read failed: read timed out/);
  assert.equal(rpc.aborts.length, rpc.calls);
  assert.equal(rpc.maxInFlight, 1);
  assert.equal(calls.send, 1);
});

test('broadcast wait: a reply from the configured RPC URL with a trailing slash added is accepted', async (t) => {
  const { r } = await broadcastWith(t, async () => included, async () => httpReply(rpcBody(stored()), { url: `${RPC_URL}/` }));
  assert.equal(r.state, 'included');
});

for (const [name, reply, cause] of [
  ['a reply that is not JSON', async () => httpReply('not json'), /not JSON/],
  ['a redirect', async () => httpReply(null, { status: 302, headers: { location: 'http://127.0.0.2:1/' } }), /redirect/],
  ['a reply marked as redirected', async () => httpReply(rpcBody(stored()), { redirected: true }), /redirect/],
  ['a reply from another host', async () => httpReply(rpcBody(stored()), { url: 'http://127.0.0.2:1/' }), /another URL/],
  ['a reply with an empty URL', async () => httpReply(rpcBody(stored()), { url: '' }), /another URL/],
  ['an HTTP 500 reply', async () => httpReply(rpcBody(stored()), { status: 500 }), /HTTP status 500/],
  ['a node result other than 200', async () => httpReply(JSON.stringify({ result: 404, response: stored() })), /node result 404/],
  ['a reply with no response member', async () => httpReply(JSON.stringify({ result: 200 })), /no response/],
  ['a reply with no body', async () => httpReply(null), /no body/],
] as const satisfies ReadonlyArray<readonly [string, Reply, RegExp]>) {
  test(`broadcast wait: ${name} is refused as an execution read and stays pending, with nothing sent again`, async (t) => {
    const { r, calls, rpc } = await broadcastWith(t, async () => included, reply);
    assert.equal(r.state, 'pending');
    assert.match(r.detail ?? '', /execution read failed/);
    assert.match(r.detail ?? '', cause);
    assert.ok(rpc.calls >= 1);
    assert.equal(calls.send, 1);
    assert.equal(calls.confirm, 0);
  });
}

const stages = ['headers', 'chunk', 'EOF', 'assembly', 'decode'];
for (const stage of stages) {
  for (const elapsed of [10_000, 10_001]) {
    test(`execution read stops at ${stage} after ${elapsed} ms even if the timer has not run`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const seen: string[] = [];
      function reach(step: string) {
        seen.push(step);
        if (step === stage) t.mock.timers.setTime(elapsed);
      }
      const bytes = Buffer.from(rpcBody(stored()));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (seen.includes('chunk')) {
            reach('EOF');
            controller.close();
          } else {
            reach('chunk');
            controller.enqueue(bytes);
          }
        },
      }, { highWaterMark: 0 });
      const response = httpReply(stream);
      const rpc = mockExecutionRpc(t, async () => { reach('headers'); return response; });
      const concat = Buffer.concat;
      t.mock.method(Buffer, 'concat', (...args: Parameters<typeof concat>) => {
        const result = concat(...args);
        reach('assembly');
        return result;
      });
      const parse = JSON.parse;
      t.mock.method(JSON, 'parse', (text: string) => {
        const result = parse(text);
        reach('decode');
        return result;
      });
      await assert.rejects(readExecutionRpc(RPC_URL, 'getTxByHash', { hash: HASH }, 10_000), /read timed out/);
      assert.deepEqual(seen, stages.slice(0, stages.indexOf(stage) + 1));
      assert.equal(rpc.inFlight, 0);
      assert.equal(stream.locked, false);
    });
  }
}

test('concurrent execution reads enforce their own deadlines at the same instant', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const rpc = mockExecutionRpc(t, answer(stored()));
  const read = (deadline: number) => readExecutionRpc(RPC_URL, 'getTxByHash', { hash: HASH }, deadline);
  const due = read(10_000);
  const later = read(10_001);
  t.mock.timers.setTime(10_000);
  await assert.rejects(due, /read timed out/);
  assert.deepEqual(await later, stored());
  assert.equal(rpc.inFlight, 0);
});

test('the execution read refuses a deadline that has already passed without calling fetch', async (t) => {
  const rpc = mockExecutionRpc(t, answer(stored()));
  await assert.rejects(readExecutionRpc(RPC_URL, 'getTxByHash', { hash: HASH }, Date.now() - 1), /read deadline reached/);
  assert.equal(rpc.calls, 0);
});

test('the execution read refuses any method but getTxByHash and any data but one hash, without calling fetch', async (t) => {
  const rpc = mockExecutionRpc(t, answer(stored()));
  const later = Date.now() + 10_000;
  await assert.rejects(readExecutionRpc(RPC_URL, 'broadcastTx', { hash: HASH }, later), /only getTxByHash/);
  await assert.rejects(readExecutionRpc(RPC_URL, 'getTxByHash', { hash: HASH, extra: 1 }, later), /exactly one hash/);
  await assert.rejects(readExecutionRpc(RPC_URL, 'getTxByHash', { hash: HASH, [Symbol()]: 1 }, later), /exactly one hash/);
  await assert.rejects(readExecutionRpc(RPC_URL, 'getTxByHash', Object.defineProperty({ hash: HASH }, 'extra', { value: 1 }), later), /exactly one hash/);
  await assert.rejects(readExecutionRpc(RPC_URL, 'getTxByHash', { hash: 7 }, later), /exactly one hash/);
  assert.equal(rpc.calls, 0);
});

test('the execution read refuses an inherited hash with an unrelated own key before fetch', async (t) => {
  const rpc = mockExecutionRpc(t, answer(stored()));
  const data = Object.setPrototypeOf({ other: 1 }, { hash: HASH });
  await assert.rejects(readExecutionRpc(RPC_URL, 'getTxByHash', data, Date.now() + 10_000), /exactly one hash/);
  assert.equal(rpc.calls, 0);
});

for (const [name, data] of [
  ['a non-enumerable own hash', Object.defineProperty({ hash: HASH }, 'hash', { enumerable: false })],
  ['an inherited toJSON', Object.setPrototypeOf({ hash: HASH }, { toJSON: () => ({ other: 1 }) })],
] as const) {
  test(`the execution read posts the checked hash with ${name}`, async (t) => {
    const rpc = mockExecutionRpc(t, answer(stored()));
    await readExecutionRpc(RPC_URL, 'getTxByHash', data, Date.now() + 10_000);
    assert.deepEqual(JSON.parse(String(rpc.requests[0]?.init.body)).params[0].data, { hash: HASH });
  });
}

test('the execution read takes the hash from a getter only once', async (t) => {
  const rpc = mockExecutionRpc(t, answer(stored()));
  let reads = 0;
  const data = { get hash() { return ++reads === 1 ? HASH : 'changed'; } };
  await readExecutionRpc(RPC_URL, 'getTxByHash', data, Date.now() + 10_000);
  assert.equal(reads, 1);
  assert.deepEqual(JSON.parse(String(rpc.requests[0]?.init.body)).params[0].data, { hash: HASH });
});

// ---------------------------------------------------------------------------
// verify.ts

test('verifyTxRefs: an included but unexecuted payment is not receipt evidence', async () => {
  const h = await harness();
  const ref = { kind: 'demos', txHash: HASH, blockNumber: 77 };
  for (const executed of [undefined, false]) {
    h.chain.txs.set(HASH, { hash: HASH, found: true, state: 'included', blockNumber: 77, ...(executed === undefined ? {} : { executed }) });
    const checks: Check[] = [];
    await verifyTxRefs([ref], h.chain, checks, 'paymentTxRefs');
    assert.equal(checks[0]?.decision, 'indeterminate');
    assert.match(checks[0]?.detail ?? '', /execution is not established/);
  }
  h.chain.txs.set(HASH, { hash: HASH, found: true, state: 'included', executed: true, blockNumber: 77 });
  const checks: Check[] = [];
  await verifyTxRefs([ref], h.chain, checks, 'paymentTxRefs');
  assert.equal(checks[0]?.decision, 'pass');
});

test('verifyArtifact: a receipt whose payment is included but unexecuted is not accepted', async () => {
  const h = await harness();
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const real = (await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code })).json.receipt;
  const issuer = (await h.call('demos_network_info')).json.safety.receipt_issuer;
  const tx = { hash: real.chain.tx_hash, found: true, state: 'included', content: { from: real.chain.from, to: real.chain.to, amount: real.chain.amount_os } };
  h.chain.txs.set(real.chain.tx_hash, tx);
  const unexecuted = await verifyArtifact(real, h.chain, { expectedSigner: issuer });
  assert.notEqual(unexecuted.decision, 'accept');
  assert.equal(unexecuted.checks.find((c) => c.check === 'chain-tx')?.decision, 'indeterminate');
  h.chain.txs.set(real.chain.tx_hash, { ...tx, executed: true });
  assert.equal((await verifyArtifact(real, h.chain, { expectedSigner: issuer })).decision, 'accept');
});

test('verifyArtifact: a receipt whose payment failed on execution is rejected end to end through getTx', async () => {
  const h = await harness();
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const real = (await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code })).json.receipt;
  const issuer = (await h.call('demos_network_info')).json.safety.receipt_issuer;
  const h2 = real.chain.tx_hash;
  const c = { type: 'native', from: real.chain.from, to: real.chain.to, amount: real.chain.amount_os };
  const failed = reading(included, { hash: h2, blockNumber: BLOCK, status: 'failed', content: c }, h2).chain;
  const r = await verifyArtifact(real, failed, { expectedSigner: issuer });
  assert.equal(r.decision, 'reject');
  const ok = reading(included, { hash: h2, blockNumber: BLOCK, status: 'confirmed', content: c }, h2).chain;
  assert.equal((await verifyArtifact(real, ok, { expectedSigner: issuer })).decision, 'accept');
});
