// Real-browser IndexedDB tests for the Agreement CREATE descriptor store: strict-durability commits, exact ten-field
// readback, UTF-8 byte bounds, conflict and corruption refusals, held/non-strict/aborted transactions, and the local
// removal guard. Lifts the purchase hold only through lift-purchase-hold.mjs; skips when DACS_TEST_CHROME is unset.
import '../helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const [
  { chromeSkipReason, createCleanupStack, launchTestChrome },
  { startLoopbackHttpsProxy },
  { switchOnHarness },
  { testClock },
] = await Promise.all([
  import('../helpers/embedded-wallet-fixtures.mjs'),
  import('../helpers/loopback-https-proxy.mjs'),
  import('../helpers/switch-on-world.mjs'),
  import('../helpers/relay-world.mjs'),
]);

const skip = chromeSkipReason() || false;

async function openDescriptorBrowser(t) {
  const cleanups = createCleanupStack();
  t.after(() => cleanups.run());
  const clock = testClock();
  const { h } = await switchOnHarness(t, {
    env: { DACS_INTENT_APPROVAL: 'on', DACS_TRUST_PROXY: '1' },
    settings: { embeddedWallet: { writes: 'testnet-tp1' }, trustProxy: true },
    appOptions: { now: clock.now },
  });
  const proxy = await startLoopbackHttpsProxy(h.origin);
  cleanups.add('loopback https proxy', 5000, () => proxy.close());
  const launched = await launchTestChrome(cleanups);
  const context = await launched.browser.newContext({ ignoreHTTPSErrors: true });
  cleanups.add('https browser context', 5000, () => context.close());
  const page = await context.newPage();
  const res = await page.goto(`${proxy.origin}/portal/assets/embedded-wallet/index.html`);
  assert.equal(res.status(), 200);
  return { h, proxy, clock, page, cleanups };
}

test('the delivery descriptor and its capabilities are committed in a strict-durability transaction before the wallet sees the request, and a failed commit passes nothing to the wallet.', { skip }, async (t) => {
  const { proxy, page } = await openDescriptorBrowser(t);
  const out = await page.evaluate(async (origin) => {
    const [{ CREATE_DESCRIPTOR_DB_NAME, createDescriptorStore }, { createStage5 }] = await Promise.all([
      import(`${origin}/portal/assets/agreement-create-descriptor.mjs`),
      import(`${origin}/portal/assets/intent/create-stage.mjs`),
    ]);

    const deleteDb = () => new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase(CREATE_DESCRIPTOR_DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('delete blocked'));
    });
    await deleteDb();

    const makeRecord = (over = {}) => ({
      operationId: 'pur_browser_1',
      deliveryId: 'delivery_0000000001',
      requestHash: 'a1'.repeat(32),
      request: '{"kind":"create"}',
      kind: 'agreement-create',
      agreementHash: 'b2'.repeat(32),
      approvalRevision: `start:${'c3'.repeat(32)}`,
      journalCapability: 'J'.repeat(43),
      relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt: '2026-12-24T12:00:00.000Z' }],
      confirmation: null,
      ...over,
    });
    const reverseKeys = (value) => (Array.isArray(value)
      ? value.map(reverseKeys)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).reverse().map((k) => [k, reverseKeys(value[k])]))
        : value);
    const catchError = async (fn) => {
      try { await fn(); return null; } catch (error) { return { name: error.name, code: error.code ?? null, message: error.message }; }
    };

    const store = createDescriptorStore({ indexedDB });
    const base = makeRecord();

    // 1. Strict-durability commit, full readback, equal reordered repeat, conflict refusal, schema and UTF-8 byte bounds.
    const emptyRead = await store.read(base.operationId);
    await store.commit(base);
    const readBack = await store.read(base.operationId);
    await store.commit(reverseKeys(base));
    const afterRepeat = await store.read(base.operationId);

    const conflicts = [];
    for (const patch of [
      { journalCapability: 'K'.repeat(43) },
      { relayCapabilities: [{ ...base.relayCapabilities[0], expiresAt: '2026-12-24T12:00:01.000Z' }] },
      { kind: 'other-kind' },
    ]) {
      conflicts.push(await catchError(() => store.commit(makeRecord(patch))));
    }
    const afterConflicts = await store.read(base.operationId);

    const nineKeys = { ...base };
    delete nineKeys.journalCapability;
    const renamedKey = { ...nineKeys, journalCap: base.journalCapability };
    const schemaErrors = {
      nineKeys: await catchError(() => store.commit(nineKeys)),
      elevenKeys: await catchError(() => store.commit({ ...base, extra: 1 })),
      renamedKey: await catchError(() => store.commit(renamedKey)),
      nonNullConfirmation: await catchError(() => store.commit(makeRecord({ confirmation: {} }))),
      overUtf8Limit: await catchError(() => store.commit(makeRecord({ operationId: 'pur_utf8_over', request: 'é'.repeat(32_769) }))),
    };
    await store.commit(makeRecord({ operationId: 'pur_utf8_exact', request: 'é'.repeat(32_768) }));
    const utf8Exact = await store.read('pur_utf8_exact');
    const afterSchema = await store.read(base.operationId);

    // 2. Held commit in real IndexedDB: a second connection holds a readwrite transaction open while commit waits.
    const holdConn = await new Promise((resolve, reject) => {
      const req = indexedDB.open(CREATE_DESCRIPTOR_DB_NAME, 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    let keepHolding = true;
    const holdTx = holdConn.transaction(['descriptors'], 'readwrite');
    const holdStore = holdTx.objectStore('descriptors');
    const pump = () => {
      if (!keepHolding) return;
      const g = holdStore.get(base.operationId);
      g.onsuccess = () => { if (keepHolding) pump(); };
    };
    pump();

    let commitSettled = false;
    const heldRecord = makeRecord({ operationId: 'pur_held_commit' });
    const pendingCommit = store.commit(heldRecord).then(() => { commitSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const settledWhileHeld = commitSettled;
    keepHolding = false;
    await new Promise((resolve) => { holdTx.oncomplete = resolve; holdTx.onabort = resolve; });
    holdConn.close();
    await pendingCommit;
    const readHeldAfterRelease = await store.read('pur_held_commit');

    // 3. Non-strict durability: dropping options from IDBDatabase.prototype.transaction aborts and persists nothing.
    const origTransaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function patchedTransaction(stores, mode, options) {
      if (this.name === CREATE_DESCRIPTOR_DB_NAME && mode === 'readwrite') return origTransaction.call(this, stores, mode);
      return origTransaction.call(this, stores, mode, options);
    };
    let nonStrictErr;
    try {
      nonStrictErr = await catchError(() => store.commit(makeRecord({ operationId: 'pur_non_strict' })));
    } finally {
      IDBDatabase.prototype.transaction = origTransaction;
    }
    const readNonStrict = await store.read('pur_non_strict');

    // 4. Readonly abort, corrupt record in real IndexedDB, and blocked/failed open via createStage5.
    const rawPut = (value) => new Promise((resolve, reject) => {
      const openReq = indexedDB.open(CREATE_DESCRIPTOR_DB_NAME, 1);
      openReq.onerror = () => reject(openReq.error);
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction(['descriptors'], 'readwrite', { durability: 'strict' });
        tx.objectStore('descriptors').put(value);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
    const corrupt = { ...makeRecord({ operationId: 'pur_corrupt' }) };
    delete corrupt.journalCapability;
    await rawPut(corrupt);
    const corruptReadErr = await catchError(() => store.read('pur_corrupt'));

    let claimCalls = 0, walletCalls = 0, viewCalls = 0;
    const stubGate = {
      checkedClaimContext: () => ({ intent: { id: 'start_1' }, agreementHash: base.agreementHash }),
      signCreateClaim: async () => { claimCalls += 1; return {}; },
      expectAgreementCreate: () => { walletCalls += 1; },
      coverCreate: () => ({ request: async () => { walletCalls += 1; return {}; } }),
      openReadbackOnly: async () => {},
    };
    const stubSession = {
      bindCreateJournal: () => { walletCalls += 1; return { lane: 'lane', unbind() {} }; },
      setRelayAccess: () => { walletCalls += 1; },
    };
    const stageCorrupt = createStage5({
      descriptors: store,
      makeJournal: () => ({}),
      boundedJson: async () => { claimCalls += 1; return { status: 200, json: {} }; },
      session: stubSession,
      now: () => Date.now(),
    });
    const corruptStageResult = await stageCorrupt({
      id: 'pur_corrupt', token: 'tok', address: '0x' + '1'.repeat(64), gate: stubGate,
      api: async () => { viewCalls += 1; return null; }, origin, start: { intent: { id: 'start_1' } },
    });

    // Blocked open followed by a late success closes the late connection immediately.
    let lateClosed = false;
    const blockedStore = createDescriptorStore({
      indexedDB: {
        open() {
          const req = {};
          queueMicrotask(() => {
            req.onblocked?.();
            req.result = { close() { lateClosed = true; } };
            req.onsuccess?.();
          });
          return req;
        },
      },
    });
    const blockedErr = await catchError(() => blockedStore.read('pur_blocked'));

    // Readonly transaction abort.
    IDBDatabase.prototype.transaction = function abortReadOnly(stores, mode, options) {
      const tx = origTransaction.call(this, stores, mode, options);
      if (this.name === CREATE_DESCRIPTOR_DB_NAME && mode === 'readonly') queueMicrotask(() => { try { tx.abort(); } catch {} });
      return tx;
    };
    let readAbortErr;
    try {
      readAbortErr = await catchError(() => store.read(base.operationId));
    } finally {
      IDBDatabase.prototype.transaction = origTransaction;
    }

    // 5. Local removal guard on a separate committed copy.
    const removable = makeRecord({ operationId: 'pur_remove' });
    await store.commit(removable);
    const badRemovals = [];
    for (const proof of [
      undefined,
      null,
      {},
      { agreement: { hash: 'd4'.repeat(32), anchorReceipt: { height: 42 } } },
      { agreement: { hash: removable.agreementHash } },
      { agreement: { hash: removable.agreementHash, anchorReceipt: null } },
      { agreement: { hash: removable.agreementHash, anchorReceipt: {} } },
      { agreement: { hash: removable.agreementHash, anchorReceipt: [1] } },
    ]) {
      badRemovals.push(await catchError(() => store.remove(removable.operationId, proof)));
    }
    const keptAfterBadRemovals = await store.read(removable.operationId);
    await store.remove(removable.operationId, { agreement: { hash: removable.agreementHash, anchorReceipt: { height: 42 } } });
    const afterGoodRemoval = await store.read(removable.operationId);

    return {
      dbName: CREATE_DESCRIPTOR_DB_NAME,
      base,
      emptyRead,
      readBack,
      afterRepeat,
      conflicts,
      afterConflicts,
      schemaErrors,
      utf8ExactLen: utf8Exact?.request?.length ?? null,
      afterSchema,
      settledWhileHeld,
      readHeldAfterRelease,
      heldRecord,
      nonStrictErr,
      readNonStrict,
      corruptReadErr,
      corruptStageResult,
      counts: { claimCalls, walletCalls, viewCalls },
      blockedErr,
      lateClosed,
      readAbortErr,
      badRemovals,
      removable,
      keptAfterBadRemovals,
      afterGoodRemoval,
    };
  }, proxy.origin);

  assert.equal(out.dbName, 'dacs-create-descriptors-v1');
  assert.equal(out.emptyRead, null);
  assert.deepEqual(out.readBack, out.base);
  assert.deepEqual(out.afterRepeat, out.base);
  assert.ok(out.conflicts.every((err) => err?.code === 'descriptor_conflict'), JSON.stringify(out.conflicts));
  assert.deepEqual(out.afterConflicts, out.base);

  assert.equal(out.schemaErrors.nineKeys?.name, 'TypeError');
  assert.ok(out.schemaErrors.nineKeys?.message.includes('journalCapability'));
  assert.equal(out.schemaErrors.elevenKeys?.name, 'TypeError');
  assert.ok(out.schemaErrors.elevenKeys?.message.includes('extra'));
  assert.equal(out.schemaErrors.renamedKey?.name, 'TypeError');
  assert.ok(out.schemaErrors.renamedKey?.message.includes('journalCapability'));
  assert.equal(out.schemaErrors.nonNullConfirmation?.name, 'TypeError');
  assert.ok(out.schemaErrors.nonNullConfirmation?.message.includes('confirmation'));
  assert.equal(out.schemaErrors.overUtf8Limit?.name, 'TypeError');
  assert.ok(out.schemaErrors.overUtf8Limit?.message.includes('request'));
  assert.equal(out.utf8ExactLen, 32_768);
  assert.deepEqual(out.afterSchema, out.base);

  assert.equal(out.settledWhileHeld, false);
  assert.deepEqual(out.readHeldAfterRelease, out.heldRecord);

  assert.equal(out.nonStrictErr?.code, 'descriptor_unavailable');
  assert.equal(out.readNonStrict, null);

  assert.equal(out.corruptReadErr?.code, 'descriptor_unreadable');
  assert.deepEqual(out.corruptStageResult, { kind: 'create', outcome: 'readback_only', code: 'descriptor_unreadable', view: null });
  assert.deepEqual(out.counts, { claimCalls: 0, walletCalls: 0, viewCalls: 1 });

  assert.equal(out.blockedErr?.code, 'descriptor_unavailable');
  assert.equal(out.lateClosed, true);
  assert.equal(out.readAbortErr?.code, 'descriptor_unavailable');

  assert.ok(out.badRemovals.every((err) => err?.code === 'descriptor_proof'), JSON.stringify(out.badRemovals));
  assert.deepEqual(out.keptAfterBadRemovals, out.removable);
  assert.equal(out.afterGoodRemoval, null);
});
