// Two tabs setting up the embedded wallet at the same time on one IndexedDB store:
// creating, importing and restoring each use store.add() in one readwrite transaction.
// The second tab receives vault_exists, shows the stored wallet address, and overwrites nothing.
// Forget wallet on this device deletes the wallet that the tab shows, after the user confirms it, and no other one.
// Deliberate replacement continues to work after that.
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
      forget: (address) => serialized(() => base.forget(address)),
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

// Two tabs over the built-in store of one browser; tab B shows wallet A before tab A changes anything.
async function twoTabsShowingA(unlockB) {
  const { shared, rawStore } = twoTabStores();
  await rawStore.create(await encryptVault({ mnemonic: PHRASE_A, password: PASSWORD_A, account: ACCOUNT_A }));
  const tabs = [ACCOUNT_B, ACCOUNT_A].map((account) => mountTab(createIndexedDbVaultStore({ indexedDB: shared }), { account, phrase: account === ACCOUNT_A ? PHRASE_A : PHRASE_B }));
  await Promise.all(tabs.map(({ handle }) => handle.ready));
  const [tabA, tabB] = tabs;
  if (unlockB) {
    const form = findForm(tabB.root, 'Unlock');
    form.querySelector('input').value = PASSWORD_A;
    await form.fire('submit');
    assert.equal(tabB.handle.getPublicState().address, ACCOUNT_A.address);
  }
  assert.ok(tabB.root.text.includes(ACCOUNT_A.address));
  return { shared, rawStore, tabA, tabB, close: () => tabs.forEach(({ handle }) => handle.destroy()) };
}

async function forget(tab, ticked = true) {
  tab.root.querySelectorAll('input').find((el) => el.attributes.type === 'checkbox').checked = ticked;
  await tab.root.querySelectorAll('button').find((el) => el.text === 'Forget wallet on this device').fire('click');
  await flush();
}

for (const unlocked of [false, true]) {
  test(`forget in a tab that shows an earlier wallet (${unlocked ? 'unlocked' : 'locked'}) keeps the wallet another tab saved since, and shows it`, async () => {
    const { rawStore, tabA, tabB, close } = await twoTabsShowingA(unlocked);
    try {
      await forget(tabA);
      const form = findForm(tabA.root, 'Create wallet');
      for (const input of form.querySelectorAll('input')) input.value = PASSWORD_B;
      await form.fire('submit');
      const saved = await rawStore.get();
      assert.equal(saved.address, ACCOUNT_B.address);

      await forget(tabB);
      assert.deepEqual(await rawStore.get(), saved, 'the wallet that this tab never showed is kept');
      const state = tabB.handle.getPublicState();
      assert.deepEqual([state.status, state.address, state.error], ['locked', null, 'vault_changed']);
      assert.ok(tabB.root.text.includes(ACCOUNT_B.address), 'the stored wallet is shown');
      assert.ok(!tabB.root.text.includes(ACCOUNT_A.address));
      assert.ok(tabB.root.text.includes('Nothing was removed.'));
      assert.equal(tabB.root.querySelectorAll('input').find((el) => el.attributes.type === 'checkbox').checked ?? false, false, 'the stored wallet needs a tick of its own');

      // The tab shows this wallet now, so a new tick forgets it.
      await forget(tabB, false);
      assert.equal(tabB.handle.getPublicState().error, 'confirm_required');
      assert.deepEqual(await rawStore.get(), saved);
      await forget(tabB);
      assert.equal(await rawStore.get(), null);
      assert.equal(tabB.handle.getPublicState().status, 'uninitialized');
    } finally {
      close();
    }
  });
}

test('forget of the shown wallet reads and deletes in one readwrite transaction', async () => {
  const { shared, rawStore, tabB, close } = await twoTabsShowingA(false);
  try {
    const before = shared.transactions.length;
    await forget(tabB);
    assert.deepEqual(shared.transactions.slice(before).map(({ mode, state }) => [mode, state]), [['readwrite', 'committed']]);
    assert.equal(await rawStore.get(), null);
    assert.deepEqual([tabB.handle.getPublicState().status, tabB.handle.getPublicState().error], ['uninitialized', null]);
  } finally {
    close();
  }
});

test('forget after another tab forgot the wallet already ends without a wallet', async () => {
  const { rawStore, tabA, tabB, close } = await twoTabsShowingA(false);
  try {
    await forget(tabA);
    await forget(tabB);
    assert.equal(await rawStore.get(), null);
    assert.deepEqual([tabB.handle.getPublicState().status, tabB.handle.getPublicState().error], ['uninitialized', null]);
  } finally {
    close();
  }
});

test('a stored record that cannot be read as a wallet can still be forgotten, with the tick', async () => {
  const { shared, tabB, close } = await twoTabsShowingA(false);
  try {
    const rows = shared.data.get('dacs-embedded-wallet-experimental').stores.get('vault').rows, [key] = rows.keys();
    rows.set(key, { ...rows.get(key), version: 99 });
    await forget(tabB, false);
    assert.equal(tabB.handle.getPublicState().error, 'confirm_required');
    assert.equal(rows.size, 1);
    await forget(tabB);
    assert.equal(shared.data.get('dacs-embedded-wallet-experimental').stores.get('vault').rows.size, 0);
    assert.deepEqual([tabB.handle.getPublicState().status, tabB.handle.getPublicState().error], ['uninitialized', null]);
  } finally {
    close();
  }
});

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
