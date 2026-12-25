// Two tabs setting up the embedded wallet at the same time on one IndexedDB store:
// creating, importing and restoring each use store.add() in one readwrite transaction.
// The second tab receives vault_exists, shows the stored wallet address, and overwrites nothing.
// Deliberate replacement continues to work after the user confirms Forget wallet on this device.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mountEmbeddedWallet, createIndexedDbVaultStore } from '../public/portal/embedded-wallet/ui.mjs';
import { encryptVault, serializeBackup } from '../public/portal/embedded-wallet/vault.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';

const PASSWORD_A = 'password of the first test wallet';
const PASSWORD_B = 'password of the second test wallet';
const PHRASE_A = Array(11).fill('abandon').concat('about').join(' ');
const PHRASE_B = Array(11).fill('zoo').concat('wrong').join(' ');
const ACCOUNT_A = { address: '0x' + 'a'.repeat(64), publicKey: 'a'.repeat(64), network: 'unconfigured', evidenceMode: 'local-key-only' };
const ACCOUNT_B = { address: '0x' + 'b'.repeat(64), publicKey: 'b'.repeat(64), network: 'unconfigured', evidenceMode: 'local-key-only' };

function makeAccountSession({ account, phrase }) {
  let active = null;
  return {
    async create() { active = { account, phrase }; return account; },
    async importMnemonic(words) {
      const match = words === PHRASE_A ? ACCOUNT_A : words === PHRASE_B ? ACCOUNT_B : account;
      active = { account: match, phrase: words };
      return match;
    },
    async exportMnemonicForUser() { return active.phrase; },
    async request() { return { success: true, data: null, error: null }; },
    lock() { active = null; },
  };
}

// Deterministic barrier over a real createIndexedDbVaultStore pair.
function twoTabStores({ barrierAfterNullGets = 0 } = {}) {
  const shared = createFakeIndexedDb();
  let waiters = 0;
  let releaseBarrier;
  const barrier = barrierAfterNullGets > 0 ? new Promise((resolve) => { releaseBarrier = resolve; }) : null;
  let writeQueue = Promise.resolve();
  const makeStore = () => {
    const base = createIndexedDbVaultStore({ indexedDB: shared });
    const serialized = (fn) => {
      const next = writeQueue.then(fn, fn);
      writeQueue = next.catch(() => {});
      return next;
    };
    return {
      kind: base.kind,
      async get() {
        const value = await base.get();
        if (value === null && barrier && waiters < barrierAfterNullGets) {
          waiters += 1;
          if (waiters === barrierAfterNullGets) releaseBarrier();
          await barrier;
        }
        return value;
      },
      create: (record) => serialized(() => base.create(record)),
      put: (record) => serialized(() => base.put(record)),
      delete: () => serialized(() => base.delete()),
    };
  };
  return { shared, storeA: makeStore(), storeB: makeStore(), rawStore: createIndexedDbVaultStore({ indexedDB: shared }) };
}

function mountTab(vaultStore, accountSpec) {
  const document = fakeDocument();
  globalThis.document = document;
  globalThis.Node = Node;
  const root = document.getElementById('wallet');
  const handle = mountEmbeddedWallet(root, {
    vaultStore,
    sessionFactory: async () => makeAccountSession(accountSpec),
  });
  return { root, handle };
}

async function waitUntil(predicate, label) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for: ${label}`);
}

const findForm = (root, buttonText) => root.querySelectorAll('form').find((f) => f.querySelectorAll('button').some((b) => b.text === buttonText));

async function unlockTab(store, accountSpec, password) {
  const tab = mountTab(store, accountSpec);
  await tab.handle.ready;
  assert.equal(tab.handle.getPublicState().status, 'locked');
  const form = findForm(tab.root, 'Unlock');
  form.querySelector('input').value = password;
  await form.fire('submit');
  await waitUntil(() => tab.root.attributes['aria-busy'] !== 'true', 'unlock settled');
  const state = tab.handle.getPublicState();
  tab.handle.destroy();
  return state;
}

test('createIndexedDbVaultStore.create uses add() atomically: the second concurrent call gets vault_exists and keeps the first record', async () => {
  const { storeA, storeB, rawStore } = twoTabStores();
  const recordA = await encryptVault({ mnemonic: PHRASE_A, password: PASSWORD_A, account: ACCOUNT_A });
  const recordB = await encryptVault({ mnemonic: PHRASE_B, password: PASSWORD_B, account: ACCOUNT_B });
  const [resA, resB] = await Promise.allSettled([storeA.create(recordA), storeB.create(recordB)]);
  assert.equal(resA.status, 'fulfilled');
  assert.equal(resB.status, 'rejected');
  assert.equal(resB.reason?.code, 'vault_exists');
  const stored = await rawStore.get();
  assert.equal(stored.address, ACCOUNT_A.address);
  assert.deepEqual(stored, recordA);
});

for (const mode of ['create', 'import', 'restore']) {
  test(`two tabs racing on ${mode}: second tab gets vault_exists, shows the existing wallet, and first key stays usable`, async () => {
    const { storeA, storeB, rawStore } = twoTabStores({ barrierAfterNullGets: 2 });
    const tabA = mountTab(storeA, { account: ACCOUNT_A, phrase: PHRASE_A });
    const tabB = mountTab(storeB, { account: ACCOUNT_B, phrase: PHRASE_B });
    await Promise.all([tabA.handle.ready, tabB.handle.ready]);
    assert.equal(tabA.handle.getPublicState().status, 'uninitialized');
    assert.equal(tabB.handle.getPublicState().status, 'uninitialized');
    try {
      let submitA;
      let submitB;
      if (mode === 'create') {
        const formA = findForm(tabA.root, 'Create wallet');
        const formB = findForm(tabB.root, 'Create wallet');
        const [pwA, cfA] = formA.querySelectorAll('input');
        const [pwB, cfB] = formB.querySelectorAll('input');
        pwA.value = PASSWORD_A; cfA.value = PASSWORD_A;
        pwB.value = PASSWORD_B; cfB.value = PASSWORD_B;
        submitA = formA.fire('submit');
        submitB = formB.fire('submit');
      } else if (mode === 'import') {
        const formA = findForm(tabA.root, 'Import wallet');
        const formB = findForm(tabB.root, 'Import wallet');
        formA.querySelector('textarea').value = PHRASE_A;
        formB.querySelector('textarea').value = PHRASE_B;
        const [pwA, cfA] = formA.querySelectorAll('input');
        const [pwB, cfB] = formB.querySelectorAll('input');
        pwA.value = PASSWORD_A; cfA.value = PASSWORD_A;
        pwB.value = PASSWORD_B; cfB.value = PASSWORD_B;
        submitA = formA.fire('submit');
        submitB = formB.fire('submit');
      } else {
        const backupA = serializeBackup(await encryptVault({ mnemonic: PHRASE_A, password: PASSWORD_A, account: ACCOUNT_A }));
        const backupB = serializeBackup(await encryptVault({ mnemonic: PHRASE_B, password: PASSWORD_B, account: ACCOUNT_B }));
        const formA = findForm(tabA.root, 'Restore backup');
        const formB = findForm(tabB.root, 'Restore backup');
        formA.querySelector('textarea').value = backupA;
        formB.querySelector('textarea').value = backupB;
        submitA = formA.fire('submit');
        submitB = formB.fire('submit');
      }
      await Promise.all([submitA, submitB]);
      await flush();

      const stateA = tabA.handle.getPublicState();
      const stateB = tabB.handle.getPublicState();
      const winner = stateA.error === null ? stateA : stateB;
      const loser = stateA.error === null ? stateB : stateA;
      const loserRoot = stateA.error === null ? tabB.root : tabA.root;
      const winnerAccount = stateA.error === null ? ACCOUNT_A : ACCOUNT_B;
      const winnerPassword = stateA.error === null ? PASSWORD_A : PASSWORD_B;

      assert.equal(winner.error, null, JSON.stringify({ stateA, stateB }));
      assert.equal(loser.error, 'vault_exists', JSON.stringify({ stateA, stateB }));
      assert.equal(loser.status, 'locked', 'the losing tab shows the existing wallet');
      assert.ok(loserRoot.text.includes(winnerAccount.address), 'the losing tab displays the winning wallet address');

      const stored = await rawStore.get();
      assert.equal(stored.address, winnerAccount.address);

      // The winning wallet remains decryptable and unlocks to the same address.
      const unlocked = await unlockTab(rawStore, { account: winnerAccount, phrase: PHRASE_A }, winnerPassword);
      assert.equal(unlocked.status, 'unlocked');
      assert.equal(unlocked.address, winnerAccount.address);
    } finally {
      tabA.handle.destroy();
      tabB.handle.destroy();
    }
  });
}

test('deliberate replacement after confirming Forget wallet on this device still works', async () => {
  const { rawStore } = twoTabStores();
  const recordA = await encryptVault({ mnemonic: PHRASE_A, password: PASSWORD_A, account: ACCOUNT_A });
  await rawStore.create(recordA);
  const tab = mountTab(rawStore, { account: ACCOUNT_B, phrase: PHRASE_B });
  await tab.handle.ready;
  try {
    assert.equal(tab.handle.getPublicState().status, 'locked');
    const forgetCheckbox = tab.root.querySelectorAll('input').find((el) => el.attributes.type === 'checkbox');
    const forgetButton = tab.root.querySelectorAll('button').find((el) => el.text === 'Forget wallet on this device');
    forgetCheckbox.checked = true;
    await forgetButton.fire('click');
    await flush();
    assert.equal(tab.handle.getPublicState().status, 'uninitialized');
    assert.equal(await rawStore.get(), null);

    const backupB = serializeBackup(await encryptVault({ mnemonic: PHRASE_B, password: PASSWORD_B, account: ACCOUNT_B }));
    const restoreForm = findForm(tab.root, 'Restore backup');
    restoreForm.querySelector('textarea').value = backupB;
    await restoreForm.fire('submit');
    await flush();
    assert.equal(tab.handle.getPublicState().error, null);
    assert.equal(tab.handle.getPublicState().status, 'locked');
    assert.equal((await rawStore.get()).address, ACCOUNT_B.address);
  } finally {
    tab.handle.destroy();
  }
});
