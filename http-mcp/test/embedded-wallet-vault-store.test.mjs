// The vault store interface: every store the wallet page or its tests use saves a new wallet with create(), which
// refuses when one is stored, and deletes one with forget(address), which keeps another wallet. Mounting the wallet
// refuses a store that lacks a method the page calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mountEmbeddedWallet, createIndexedDbVaultStore, createMemoryVaultStore } from '../public/portal/embedded-wallet/ui.mjs';
import { encryptVault, VaultError } from '../public/portal/embedded-wallet/vault.mjs';
import { pageInstallRecorders } from './helpers/embedded-wallet-fixtures.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { Node, fakeDocument } from './helpers/portal-auto-dom.mjs';

const wallet = (digit) => encryptVault({ mnemonic: `TEST phrase ${digit}`, password: 'password of a test wallet',
  account: { address: '0x' + digit.repeat(64), publicKey: digit.repeat(64) } });

// The store that the browser tests install in the page, installed here in a stand-in window.
function browserTestStore(t) {
  globalThis.window = { __ewVaultError: VaultError };
  t.after(() => { delete globalThis.window; });
  pageInstallRecorders();
  return globalThis.window.__ewVaultStore;
}

const stores = {
  'the memory store': () => createMemoryVaultStore(),
  'the IndexedDB store': () => createIndexedDbVaultStore({ indexedDB: createFakeIndexedDb() }),
  'the store of the browser tests': browserTestStore,
};

for (const [name, makeStore] of Object.entries(stores)) {
  test(`${name}: create saves the first wallet, and a second create answers vault_exists and keeps the first`, async (t) => {
    const store = makeStore(t), [first, second] = await Promise.all([wallet('a'), wallet('b')]);
    await store.create(first);
    await assert.rejects(store.create(second), (error) => error instanceof VaultError && error.code === 'vault_exists');
    assert.deepEqual(await store.get(), first);
  });

  test(`${name}: forget keeps another wallet than the named one and deletes the named one`, async (t) => {
    const store = makeStore(t), [first, second] = await Promise.all([wallet('a'), wallet('b')]);
    assert.equal(await store.forget(first.address), true, 'nothing is stored');
    await store.create(second);
    assert.equal(await store.forget(first.address), false);
    assert.deepEqual(await store.get(), second);
    assert.equal(await store.forget(second.address), true);
    assert.equal(await store.get(), null);
  });
}

test('the store of the browser tests records a create by its name', async (t) => {
  const store = browserTestStore(t);
  await store.create(await wallet('a'));
  assert.deepEqual(globalThis.window.__ewVaultWrites.map(({ op }) => op), ['create']);
});

test('mounting refuses a vault store that lacks a method the page calls, names the method and leaves the page as it is', async () => {
  const document = fakeDocument();
  globalThis.document = document;
  globalThis.Node = Node;
  const root = document.getElementById('wallet');
  const whole = createIndexedDbVaultStore({ indexedDB: createFakeIndexedDb() });
  for (const method of ['get', 'create', 'forget']) {
    const store = Object.fromEntries(Object.entries(whole).filter(([name]) => name !== method));
    assert.throws(() => mountEmbeddedWallet(root, { sessionFactory: async () => ({}), vaultStore: store }),
      (error) => error instanceof TypeError && new RegExp(`vaultStore.*\\b${method}\\b`).test(error.message), method);
  }
  assert.equal(root.querySelectorAll('p').length, 0, 'nothing was rendered');
  const handle = mountEmbeddedWallet(root, { sessionFactory: async () => ({}), vaultStore: whole });
  await handle.ready;
  assert.equal(handle.getPublicState().status, 'uninitialized');
  handle.destroy();
});
