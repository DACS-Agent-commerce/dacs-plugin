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
    assert.equal(leased.status, refuse ? 403 : 200);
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
