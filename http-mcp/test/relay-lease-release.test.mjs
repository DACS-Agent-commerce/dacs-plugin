import test from 'node:test';
import assert from 'node:assert/strict';
import { transport } from './helpers/signed-transport-calls.mjs';
await import('./helpers/lift-purchase-hold.mjs');
const { signedWorld, createFlow } = await import('./helpers/signed-relay-world.mjs');

const grantOf = (s, relay) => s.w.db.prepare('SELECT lease_hash FROM signed_relay_grants WHERE capability_hash=?').get(relay.capabilityHash);

test.beforeEach(() => { transport.calls.length = 0; transport.gate = null; });

test('only an unsaved lease goes back to the client at the signature step', async t => {
  for (const refuse of [false, true]) {
    transport.calls.length = 0;
    const s = await signedWorld(t), f = await createFlow(s), record = s.w.admission.recordLease;
    if (refuse) s.w.admission.recordLease = input => record({ ...input, leaseId: 'invalid' });
    const bound = await f.steps.bind(), leased = await f.steps.signature(bound.body.binding);
    assert.equal(leased.status, refuse ? 500 : 200);
    assert.equal(grantOf(s, f.relay).lease_hash === null, refuse);
    assert.deepEqual(transport.calls, refuse ? ['bind', 'signature', 'release'] : ['bind', 'signature']);
  }
});

test('a refused lease record keeps its answer and logs a single release error', async t => {
  const s = await signedWorld(t), f = await createFlow(s);
  const bound = await f.steps.bind();
  s.w.admission.recordLease = () => { throw new Error('record refused'); };
  transport.gate = async stage => { if (stage === 'release') throw new Error('private transport detail'); };
  const answer = await f.steps.signature(bound.body.binding);
  assert.deepEqual([answer.status, answer.body.error, grantOf(s, f.relay).lease_hash], [500, 'network_binding_unavailable', null]);
  assert.deepEqual(transport.calls, ['bind', 'signature', 'release']);
  const lines = s.logger.lines.filter(line => line.includes('native_wallet_lease_release_failed'));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /private transport detail|leaseId/);
  assert.deepEqual([s.node.confirms, s.node.broadcasts], [[], []]);
});

const { gatedRelay, turns, until } = await import('./helpers/gated-relay.mjs');
const { registerHeldTransportFacade } = await import(new URL('./wallet/devnet-native-transport.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

// Control the signature answer and the release independently of the client's own connection fence.
async function releasing(t, release, signature = Promise.resolve()) {
  const s = await signedWorld(t), { w } = s, calls = [], leaseId = 'c'.repeat(32);
  const client = {
    walletBinding(request) {
      calls.push(request);
      if (request.phase === 'bind') return Promise.resolve({ binding: {} });
      if (request.phase === 'signature') return signature.then(() => ({ leaseId, expiresAt: Date.now() + 30_000 }));
      return release();
    },
  };
  registerHeldTransportFacade(client, w.nativeTransport);
  w.nativeTransport = client;
  const g = await gatedRelay(s, { busyWaitMs: 3000 }), first = g.buyer('first'), next = g.buyer('next');
  const bound = await first.bind();
  assert.equal(bound.status, 200);
  const record = w.admission.recordLease;
  let records = 0;
  w.admission.recordLease = input => { records++; return record({ ...input, leaseId: 'invalid' }); };
  const sign = signal => first.signature(bound.body.binding, { signal });
  const check = expected => {
    assert.deepEqual(calls.map(call => call.phase), ['bind', 'signature', 'release', 'bind']);
    assert.deepEqual(calls[2], { phase: 'release', address: first.wallet.address, leaseId });
    assert.deepEqual([records, first.grant().lease_hash, next.admissions(), s.node.confirms, s.node.broadcasts], [expected, null, 1, [], []]);
  };
  return { g, next, sign, calls, check };
}

for (const left of [false, true]) {
  test(left ? 'a page that leaves during signature gives back its lease before the next bind'
    : 'the next bind and the page wait for the unsaved lease to be returned', async t => {
    const signature = Promise.withResolvers(), release = Promise.withResolvers(), page = new AbortController();
    const { g, next, sign, calls, check } = await releasing(t, () => release.promise, signature.promise);
    let answered = false, waiting;
    const answer = sign(page.signal).catch(error => error.name).finally(() => { answered = true; });
    try {
      await until('signature requested', () => calls.length === 2);
      if (left) {
        page.abort();
        assert.equal(await answer, 'AbortError');
        await until('page closed', () => g.left('first'));
      }
      waiting = next.bind();
      await until('next buyer waiting', () => g.asked('next') >= 2);
      signature.resolve();
      await until('lease returned to the client', () => calls.length >= 3);
      g.clock.ahead = 31_000;
      await turns();
      assert.deepEqual([answered, calls.length, next.admissions()], [left, 3, 0]);
      release.resolve();
      if (!left) assert.equal((await answer).status, 500);
      assert.equal((await waiting).status, 200);
      check(left ? 0 : 1);
    } finally {
      signature.resolve();
      release.resolve();
      await waiting;
    }
  });
}

for (const throws of [false, true]) {
  test(throws ? 'a synchronous release error preserves the refusal and lets the next buyer bind'
    : 'a pending release bounds the wait for the page and the next buyer', async t => {
    let started;
    const { g, next, sign, check } = await releasing(t, () => {
      started = performance.now();
      if (throws) throw new Error('client detail');
      return new Promise(() => {});
    });
    const answer = sign(AbortSignal.timeout(10_000)).then(result => ({ result, elapsed: performance.now() - started }));
    await until('release started', () => started !== undefined);
    const waiting = next.bind();
    const { result, elapsed } = await answer;
    const bound = await waiting;
    assert.deepEqual([result.status, result.body.error], [500, 'network_binding_unavailable']);
    assert.ok(elapsed < 2000, 'the page gets the refusal within the release budget and scheduling margin');
    if (!throws) assert.ok(elapsed >= 450, 'the relay gives the release time to finish');
    assert.equal(bound.status, 200);
    check(1);
    const warnings = g.logger.lines.filter(line => line.includes('native_wallet_lease_release_failed'));
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /client detail|leaseId/);
  });
}
