// What the portal's walletSign returns, run from the shipped portal.js in a VM with a scripted wallet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
function section(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `portal.js has ${from}`);
  return source.slice(start, end);
}
const signer = section('function envelopeError(', 'async function connect()') + section('async function walletSign(', '// Only values under hash-named keys');

async function sign({ answer, effect, walletSource = 'embedded' }) {
  const requests = [];
  const provider = { isDacsEmbeddedWallet: walletSource === 'embedded', request: async (request) => { requests.push(request); return answer; } };
  const walletSign = vm.runInNewContext(`${signer}; walletSign`, { provider, walletSource });
  const result = await walletSign('TEST-message', effect);
  // Objects made in the VM have that realm's prototype; copy them so deepEqual compares only the members.
  return { requests, result: typeof result === 'string' ? result : { ...result } };
}

const effect = { operationId: 'TEST', purpose: 'approval' };
const signed = { signature: 'TEST-signature', type: 'ed25519', address: 'TEST-address' };

test('an effect signature the wallet submitted returns only the signature and the submitted answer', async () => {
  const submitted = { status: 'approved' };
  const { requests, result } = await sign({ answer: { success: true, data: { ...signed, submitted } }, effect });
  assert.deepEqual(result, { signature: 'TEST-signature', submitted });
  assert.equal(requests[0].effect, effect);
});

test('an effect signature the wallet did not submit returns only the signature, for every answer form', async () => {
  for (const answer of [{ success: true, data: signed }, { success: true, data: 'TEST-signature' }, { signature: 'TEST-signature' }, 'TEST-signature']) {
    assert.deepEqual((await sign({ answer, effect })).result, { signature: 'TEST-signature' }, JSON.stringify(answer));
  }
});

test('an extension never receives the effect, and its own submitted member is not taken as a submission', async () => {
  const { requests, result } = await sign({ answer: { success: true, data: { ...signed, submitted: { status: 'approved' } } }, effect, walletSource: 'extension' });
  assert.deepEqual(result, { signature: 'TEST-signature' });
  assert.deepEqual(Object.keys(requests[0]), ['method', 'params']);
});

test('without an effect the result stays the signature string', async () => {
  for (const answer of [{ success: true, data: signed }, 'TEST-signature']) assert.equal((await sign({ answer })).result, 'TEST-signature');
});
