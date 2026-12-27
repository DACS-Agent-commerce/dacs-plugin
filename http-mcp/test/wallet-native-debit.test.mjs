// Embedded wallet native payment debit checks on the simulated loopback profile
// using the real bundled Demos SDK and the simulated loopback node.
import { localEffect } from './helpers/wallet-check.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startSdkChainFixture } from './helpers/embedded-wallet-transaction-chain.mjs';
import { SIGNED_CHANGES, CONFIRMED_CHANGES } from './helpers/native-debit-cases.mjs';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/portal/assets/embedded-wallet/index.html');
const { createSdkWalletSession } = await import('../public/portal/embedded-wallet/sdk-provider.mjs');
const { Demos, Identities, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const SELLER = `0x${'71'.repeat(32)}`;
const AMOUNT_OS = '2000000000';
const PHRASE = new Demos().newMnemonic();

function nativePayment(from, nonce) {
  return {
    content: {
      type: 'native',
      from,
      to: SELLER,
      amount: AMOUNT_OS,
      data: ['native', { nativeOperation: 'send', args: [SELLER, AMOUNT_OS] }],
      nonce,
      timestamp: 1_700_000_000_000,
      transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
    },
    signature: null,
    hash: '',
    status: '',
    blockNumber: null,
  };
}

async function openChain(t, fees = {}) {
  const chain = await startSdkChainFixture({ networkFee: 3, rpcFee: 5, ...fees });
  t.after(() => chain.close());
  return chain;
}

async function send(t, chain, DemosCtor = Demos) {
  let signCalls = 0;
  class CountingDemos extends DemosCtor {
    async sign(...args) {
      signCalls += 1;
      return super.sign(...args);
    }
  }
  const approvals = [];
  const session = createSdkWalletSession({
    DemosCtor: CountingDemos,
    IdentitiesCtor: Identities,
    validateMnemonic,
    transactionTransport: { profile: 'simulated-loopback', network: 'demos-testnet', rpcUrl: chain.url },
    approve: async (request) => {
      approvals.push(request);
      return true;
    },
  });
  t.after(() => session.lock());
  const { address } = await session.importMnemonic(PHRASE);
  const beforeCalls = chain.calls.length;
  const result = await session.request({
    method: 'sendTransaction',
    effect: localEffect('purchase', 'payment', () => session.getPublicAccount()?.address === address),
    params: [nativePayment(address, chain.nonceOf(address) + 1)],
  });
  session.lock();
  const executeCalls = chain.calls.slice(beforeCalls).filter((call) => call.startsWith('execute:'));
  return { result, approvals, signCalls, executeCalls, address };
}

function reSigningDemos(change) {
  return class extends Demos {
    async sign(tx, options) {
      const signed = await super.sign(tx, options);
      change?.(signed.content);
      signed.hash = createHash('sha256').update(JSON.stringify(signed.content), 'utf8').digest('hex');
      const sig = await this.crypto.sign('ed25519', new TextEncoder().encode(signed.hash));
      signed.signature = { type: 'ed25519', data: Buffer.from(sig.signature).toString('hex') };
      return signed;
    }
  };
}

function confirmingDemos(change) {
  return class extends Demos {
    async confirm(tx) {
      const validity = await super.confirm(tx);
      change(validity.response.data);
      return validity;
    }
  };
}

test("a payment's approval shows the whole debit, and the wallet signs and sends exactly that once", async (t) => {
  const chain = await openChain(t);
  const { result, approvals, signCalls, executeCalls, address } = await send(t, chain);

  assert.equal(approvals.length, 1);
  assert.equal(signCalls, 1);
  assert.deepEqual(executeCalls, ['execute:confirmTx', 'execute:broadcastTx']);
  assert.equal(chain.broadcasts.length, 1);

  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(chain.broadcasts, [{ hash: result.data.hash, applied: true }]);

  const debit = { ...approvals[0].content.debit };
  delete debit.note;
  assert.deepEqual(debit, {
    sellerAmountDem: '2',
    sdkGasDem: '1',
    networkFeeDem: '3',
    rpcFeeDem: '5',
    additionalFeeDem: '0',
    totalDem: '11',
    totalOs: '11000000000',
  });
  assert.match(approvals[0].purpose, /Total debit 11 DEM/);
  assert.equal(approvals[0].content.to, SELLER);

  const stored = chain.txs.get(result.data.hash).content;
  assert.equal(stored.gcr_edits.length, 4);
  assert.deepEqual(
    stored.gcr_edits.map(({ type, operation, account, amount, isRollback }) => ({
      type,
      operation,
      account,
      amount,
      isRollback,
    })),
    [
      { type: 'balance', operation: 'remove', account: address, amount: '2000000000', isRollback: false },
      { type: 'balance', operation: 'add', account: SELLER, amount: '2000000000', isRollback: false },
      { type: 'balance', operation: 'remove', account: address, amount: '1000000000', isRollback: false },
      { type: 'nonce', operation: 'add', account: address, amount: 1, isRollback: false },
    ],
  );
  assert.deepEqual(stored.transaction_fee, {
    network_fee: '3000000000',
    rpc_fee: '5000000000',
    additional_fee: '0',
    rpc_address: null,
  });

  const buyerDebits = stored.gcr_edits
    .filter((edit) => edit.type === 'balance' && edit.operation === 'remove' && edit.account.toLowerCase() === address.toLowerCase())
    .reduce((sum, edit) => sum + BigInt(edit.amount), 0n);
  const totalFromStored = buyerDebits
    + BigInt(stored.transaction_fee.network_fee)
    + BigInt(stored.transaction_fee.rpc_fee);
  assert.equal(totalFromStored.toString(), debit.totalOs);
});

for (const [label, change] of SIGNED_CHANGES) {
  test(`a signed payment with ${label} is never confirmed or sent`, async (t) => {
    const chain = await openChain(t);
    const { result, approvals, signCalls, executeCalls, address } = await send(t, chain, reSigningDemos(change));

    assert.equal(approvals.length, 1);
    assert.equal(signCalls, 1);
    assert.deepEqual(executeCalls, []);
    assert.deepEqual(chain.broadcasts, []);
    assert.equal(chain.nonceOf(address), 0);
    assert.equal(result.success, false);
    assert.equal(result.error.code, 'payload_mismatch');

    const control = await send(t, chain, reSigningDemos(null));
    assert.equal(control.result.success, true, JSON.stringify(control.result.error));
    assert.equal(chain.broadcasts.length, 1);
  });
}

for (const [label, change] of CONFIRMED_CHANGES) {
  test(`a payment the node confirms with ${label} is never sent`, async (t) => {
    const chain = await openChain(t);
    const { result, approvals, executeCalls, address } = await send(t, chain, confirmingDemos(change));

    assert.equal(approvals.length, 1);
    assert.deepEqual(executeCalls, ['execute:confirmTx']);
    assert.deepEqual(chain.broadcasts, []);
    assert.equal(chain.nonceOf(address), 0);
    assert.equal(result.success, false);
    assert.equal(result.error.code, 'confirm_rejected');

    const control = await send(t, chain, Demos);
    assert.equal(control.result.success, true, JSON.stringify(control.result.error));
    assert.equal(chain.broadcasts.length, 1);
  });
}

for (const [label, fees] of [
  ['a network fee', { networkFee: 0.5 }],
  ['an RPC fee', { rpcFee: 0.5 }],
]) {
  test(`a payment with ${label} the wallet cannot show exactly is refused before approval`, async (t) => {
    const chain = await openChain(t, fees);
    const { result, approvals, signCalls, executeCalls, address } = await send(t, chain);

    assert.equal(approvals.length, 0);
    assert.equal(signCalls, 0);
    assert.deepEqual(executeCalls, []);
    assert.deepEqual(chain.broadcasts, []);
    assert.equal(chain.nonceOf(address), 0);
    assert.equal(result.success, false);
    assert.equal(result.error.code, 'unsupported');
  });
}
