// Overnight ORDINARY functional acceptance of the offline launcher's fixture
// chain through its public RPC. SIMULATED fixtures only. NOT a security review,
// NOT live Demos testnet, NOT ChatGPT, NOT v0.1 acceptance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureChain, deriveStorageAddress } from '../bin/offline-fixtures/chain.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { signTx, submitTx, rpc, readStoragePublic } from './helpers/overnight-acceptance-dashboard.mjs';

// Fixture chain storage-program CREATE: ordinary accepting and refusing
// controls (fixture behaviour, not protocol probing).
test('OA-U4 fixture chain: a correct storage-program CREATE is accepted and readable; a CREATE at an already-used address is refused and changes nothing', { timeout: 30_000 }, async () => {
  const chain = await startFixtureChain();
  try {
    const w = createEphemeralWallet();
    const make = (nonce, programName, data) => {
      const storageAddress = deriveStorageAddress(w.address, programName, nonce);
      return { content: { type: 'storageProgram', from: w.address, to: storageAddress, amount: 0, data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress, programName, encoding: 'json', data }], nonce, timestamp: Date.now(), transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } } };
    };
    // Accepting control.
    const good = make(1, 'overnight-a', { hello: 'world', n: 1 });
    const ok1 = await submitTx(chain.url, signTx(w, good));
    assert.equal(ok1.broadcast, true, ok1.reason);
    const stored = await readStoragePublic(chain.url, good.content.to);
    assert.deepEqual([stored.http, stored.body.owner, stored.body.data], [200, w.address, { hello: 'world', n: 1 }]);
    assert.equal(chain.nonceOf(w.address), 1);
    assert.equal(chain.stats().storagePrograms, 1);
    // Already-used address: the next nonce's derived address pre-occupied.
    const next = make(2, 'overnight-b', { second: true });
    chain.seedStorage(next.content.to, { data: { occupied: true }, owner: `0x${'1'.repeat(64)}` });
    const refused = await submitTx(chain.url, signTx(w, next));
    assert.equal(refused.confirmed, false);
    assert.match(refused.reason, /already exists/);
    assert.deepEqual((await readStoragePublic(chain.url, next.content.to)).body.data, { occupied: true }, 'existing program unchanged');
    assert.equal(chain.nonceOf(w.address), 1, 'nonce unchanged by a refused write');
    // A correct write at a fresh address still works afterwards.
    const later = make(2, 'overnight-c', { third: true });
    assert.equal((await submitTx(chain.url, signTx(w, later))).broadcast, true);
    assert.equal(chain.stats().storagePrograms, 3);
    // Unknown address read is a plain 404.
    assert.equal((await readStoragePublic(chain.url, `stor-${'0'.repeat(40)}`)).http, 404);
    const status = await rpc(chain.url, { method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash: ok1.txHash } }] });
    assert.equal(status.response.state, 'included');
  } finally {
    await chain.close();
  }
});
