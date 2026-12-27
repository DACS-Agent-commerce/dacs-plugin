import test from 'node:test';
import assert from 'node:assert/strict';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { portalAuthChallenge } from './helpers/portal-auth-challenges.mjs';

const address = '0x' + '1'.repeat(64), origin = 'https://portal.example';
const purchase = 'dacs-payee-bound-agreement:v1:' + 'a'.repeat(64);

async function question() {
  const calls = [], saved = [], sent = [], order = [];
  const prompt = Promise.withResolvers(), answer = Promise.withResolvers();
  class WalletDouble {
    newMnemonic() { return 'TEST'; }
    async connectWallet() {}
    getAddress() { return address; }
    disconnect() {}
    async signMessage(message) {
      order.push('sign');
      calls.push(message);
      return { type: 'ed25519', data: '1'.repeat(128) };
    }
  }
  const wallet = createSdkWalletSession({ DemosCtor: WalletDouble, approve() {
    order.push('prompt');
    prompt.resolve();
    return answer.promise;
  } });
  await wallet.create();
  const run = async (effect, message = purchase) => {
    const result = await wallet.request({ method: 'sign', params: [message], effect });
    if (result.success) {
      saved.push(result.data.signature);
      sent.push({ message, signature: result.data.signature });
    }
    return result;
  };
  return { wallet, run, prompt, answer, order, counts: () => [calls.length, saved.length, sent.length] };
}

for (const state of ['pause', 'new wallet link', 'lost answer', 'expired', 'ready']) {
  test(`the purchase question is followed by a fresh check for ${state}`, async () => {
    const w = await question();
    let paused = false, link = 1, online = true, live = true;
    const pending = w.run({ operationId: 'TEST', purpose: 'approval', approval: () => live,
      async approvalRefresh() {
        w.order.push('check');
        if (!online) throw new Error('No response');
        return !paused && link === 1;
      } });
    await w.prompt.promise;
    if (state === 'pause') paused = true;
    if (state === 'new wallet link') link++;
    if (state === 'lost answer') online = false;
    if (state === 'expired') live = false;
    w.answer.resolve(true);
    const result = await pending, ok = state === 'ready';
    assert.deepEqual(w.counts(), ok ? [1, 1, 1] : [0, 0, 0]);
    assert.deepEqual(w.order, ok ? ['prompt', 'check', 'sign'] : ['prompt', 'check']);
    if (!ok) assert.equal(result.error.code, 'approval_consumed');
  });
}

test('purchase requests require a refresh and the same open session at its answer', async () => {
  for (const effect of [undefined, { operationId: 'TEST' }, { approvalRefresh: () => undefined }]) {
    const w = await question();
    w.answer.resolve(true);
    assert.equal((await w.run(effect)).error?.code, 'approval_consumed');
    assert.deepEqual(w.counts(), [0, 0, 0]);
  }
  const w = await question();
  w.answer.resolve(true);
  assert.equal((await w.run({ approval: () => true, approvalRefresh() { w.wallet.lock(); return true; } })).error.code, 'locked');
  assert.deepEqual(w.counts(), [0, 0, 0]);
});

test('sign-in and wallet linking use their own approved challenges', async () => {
  for (const purpose of ['account-login', 'link-wallet']) {
    const w = await question();
    w.answer.resolve(true);
    const message = portalAuthChallenge({ address, origin, purpose });
    assert.equal((await w.run(undefined, message)).success, true);
    assert.deepEqual(w.order, ['prompt', 'sign']);
    assert.deepEqual(w.counts(), [1, 1, 1]);
  }
});

test('the payment question refreshes the handoff before the transaction signer', async () => {
  const order = [];
  class WalletDouble {
    newMnemonic() { return 'TEST'; }
    async connectWallet() {}
    getAddress() { return address; }
    async connect(url) { this.rpc_url = url; }
    async nodeCall() { return { networkFee: 0, rpcFee: 0 }; }
    async sign() { order.push('sign'); throw new Error('No transaction'); }
  }
  const wallet = createSdkWalletSession({ DemosCtor: WalletDouble,
    transactionTransport: { profile: 'simulated-loopback', network: 'TEST', rpcUrl: 'http://localhost' },
    approve() { order.push('prompt'); return true; } });
  await wallet.create();
  const to = '0x' + '2'.repeat(64), amount = '1000000000';
  const content = { type: 'native', from: address, to, amount, nonce: 1, data: ['native', { nativeOperation: 'send', args: [to, amount] }] };
  const result = await wallet.request({ method: 'sendTransaction', params: [{ content }],
    effect: { operationId: 'TEST', purpose: 'payment', approvalRefresh() { order.push('check'); return false; } } });
  assert.deepEqual(order, ['prompt', 'check']);
  assert.equal(result.error.code, 'approval_consumed');
});
