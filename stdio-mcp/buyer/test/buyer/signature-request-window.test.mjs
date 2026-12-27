// The time in which the installed client takes a wallet's own signed request for a signature: two minutes before and after its clock
// (`AUTH_WINDOW_MS` in its `src/wallet/devnet-native-transport.mjs`). The node is a double, and no key of a wallet is used.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { TP1_DELIVERY_SOURCE_OPTIONS } from '@kynesyslabs/dacs-client/wallet/devnet-delivery-transport';
import { createStepSessionRig, ENDPOINT, TRANSPORT_AUTHORITY } from '../helpers/step-session.mjs';
import { party } from './purchase-world.mjs';

const { createDevnetAgreementTransport } = await import(new URL('./wallet/devnet-native-transport.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);

const NOW = 1_793_102_400_000, LIMIT_MS = 120_000, SENDER = party('signature request sender');
/** The headers of a request that the sender signed at this time. */
function signedAt(time) {
  const identity = `ed25519:${SENDER.address}`, timestamp = String(time), message = createHash('sha256').update(`${identity}:${timestamp}`).digest('hex');
  return { identity, timestamp, signature: SENDER.sign(message).toString('hex') };
}

test('a request for a signature is taken up to two minutes from the time of the client and refused one millisecond later', async t => {
  const clock = { now: () => NOW }, rig = createStepSessionRig(t, { clock, guards: { effectsStopped: () => false } }), { opening: { owner, durableJournal, node } } = await rig.prepare();
  const never = name => () => { throw new Error(`nothing is signed or sent through ${name}`); }, { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  // A taken request holds the connection until its lease is released.
  let held = 0;
  const holdFence = async () => { held++; return { run: work => work(), async release() { held--; } }; };
  const boundary = { holdFence, ...Object.fromEntries(['withOperation', 'signPass', 'dispatchPass', 'signAuthentication'].map(name => [name, never(name)])) };
  const transport = createDevnetAgreementTransport({ ...TP1_DELIVERY_SOURCE_OPTIONS, expected: { network, chainIdentity, pinVersion, endpoint: ENDPOINT, transportAuthority: TRANSPORT_AUTHORITY },
    transportOwner: owner, journal: durableJournal, boundary, fetchImpl: node.fetch, now: clock.now });
  t.after(() => transport.close());
  const { address } = SENDER, { binding } = await transport.walletBinding({ phase: 'bind', address }, signedAt(NOW));

  for (const time of [NOW - LIMIT_MS, NOW + LIMIT_MS]) {
    const { leaseId } = await transport.walletBinding({ phase: 'signature', address, binding }, signedAt(time));
    assert.deepEqual([typeof leaseId, held], ['string', 1], `${time - NOW} ms`);
    await transport.walletBinding({ phase: 'release', address, leaseId });
    assert.equal(held, 0);
  }
  const { length } = node.calls;
  for (const time of [NOW - LIMIT_MS - 1, NOW + LIMIT_MS + 1]) for (const request of [{ phase: 'signature', address, binding }, { phase: 'bind', address }]) {
    await assert.rejects(transport.walletBinding(request, signedAt(time)), { code: 'wallet_auth_stale' }, `${request.phase} ${time - NOW} ms`);
  }
  assert.deepEqual([node.calls.length, held], [length, 0], 'a refused request asks the node nothing and holds nothing');
  assert.deepEqual(rig.counts(), { keystoreEntries: 0, signatures: 0, sends: 0 });
});
