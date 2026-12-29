// Payment tests for stop markers (all three real filesystem paths), state-directory handling,
// Approval 2 to send event order, and substituted or refused chain identity after Start.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFactoryWorld, forget, observed } from '../helpers/factory-world.mjs';
import {
  createPayBarrierTemplate, later, MARKERS, openPayBarrierFromTemplate,
  settle, statesOf,
} from '../helpers/pay-barrier-world.mjs';

const { bindTp1Profile } = await import('@kynesyslabs/dacs/wire');
const { bindStdioTestnet, createGuards } = await import('../../src/guards.mjs');
const { createPageApproval, pageAnswer } = await import('../../src/page.mjs');
const { createPurchaseRuntime } = await import('../../src/runtime.mjs');

const PAY_PIN_CHILD = fileURLToPath(new URL('../helpers/pay-pin-child.mjs', import.meta.url));
const OTHERS = {
  mainnet: ['pin-mainnet.mjs', 'tp1_identity_record_invalid'],
  'self-made': ['pin-self-made.mjs', 'tp1_identity_unapproved'],
};
const OTHER_CHAIN = 'e5'.repeat(32);
const NOTHING = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };
const read = result => JSON.parse(result.content[0].text);
const nativeFetch = globalThis.fetch;

let sharedTpl = null;
const getTpl = () => (sharedTpl ??= createPayBarrierTemplate());

// Opening the template settles the executed order before any payment stop.
function checkAfterOrder(saved, held) {
  const order = saved.debits.find(row => row.stage === 'anchor');
  assert.equal(order.released, true);
  assert.equal(order.settlements.length, 1);
  assert.match(order.settlements[0].id, /:executed$/);
  assert.deepEqual(order.remaining, order.parts);
  assert.ok(order.remaining.networkFeeOs > 0n);
  assert.deepEqual(saved.held, held);
}

test.beforeEach(forget);

describe('payment stop markers and state directory checks', () => {
  for (const marker of [MARKERS.KILL, MARKERS.STOP, MARKERS.KEYS]) {
    test(`${marker} before the payment page stops the write with zero payment signatures and sends`, async t => {
      let triggered = false;
      const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl(), {
        onPage(phase, input, current) {
          const isPayWrite = input.card?.headline?.startsWith('PAY ') && !input.card?.rows?.some(([label, value]) => label === 'Approval' && value === 'Pay');
          if (phase === 'prepare' && !triggered && isPayWrite) {
            triggered = true;
            current.raise(marker);
          }
        },
      });
      const res = await world.pay(anchored);
      assert.equal(triggered, true, 'reached payment page entry');
      assert.equal(res.code, null, res.message);
      assert.deepEqual([res.value.outcome.class, res.value.outcome.code, res.value.outcome.reason], ['held', 'writes_stopped', 'kill'], JSON.stringify(res.value.outcome));
      assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
      assert.equal(world.pages.filter(p => p.kind === 'payment').length, 0);
      const saved = await world.saved(anchored.id);
      assert.equal(saved.entry.payment, 'approved');
      assert.deepEqual([res.value.outcome.cause, saved.approval2.closed, world.count('service.cancel')], ['writes_stopped', false, 0]);
      checkAfterOrder(saved, ['payment']);
    });

    test(`${marker} while the payment page is open keeps the approval open with zero payment signatures and sends`, async t => {
      let triggered = false;
      const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl(), {
        answer(shown, current) {
          if (shown.kind === 'payment' && !triggered) {
            triggered = true;
            current.raise(marker);
          }
          return 'approve';
        },
      });
      const res = await world.pay(anchored);
      assert.equal(triggered, true, 'reached open payment page');
      assert.equal(res.code, null, res.message);
      assert.deepEqual([res.value.outcome.class, res.value.outcome.code, res.value.outcome.reason], ['held', 'writes_stopped', 'kill'], JSON.stringify(res.value.outcome));
      assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
      const saved = await world.saved(anchored.id);
      assert.equal(saved.entry.payment, 'approved');
      assert.deepEqual([res.value.outcome.cause, saved.approval2.closed, world.count('service.cancel')], ['writes_stopped', false, 0]);
      checkAfterOrder(saved, ['payment']);
    });

    test(`${marker} between the payment yes and the signature prevents signing and sending`, async t => {
      let triggered = false;
      const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl());
      world.on('wallet.authorizePaidWrite', async run => {
        const permit = await run();
        if (!triggered) {
          triggered = true;
          world.raise(marker);
        }
        return permit;
      });
      const res = await world.pay(anchored);
      assert.equal(triggered, true, 'reached permit before signing');
      assert.equal(res.code, null, res.message);
      assert.notEqual(res.value.status, 'settled_verified');
      assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
      const saved = await world.saved(anchored.id);
      assert.equal(saved.entry.payment, 'approved');
      checkAfterOrder(saved, ['payment']);
    });
  }

  test('direct payment page revokes a pending link for each stop marker alone', async t => {
    let sampleCard = null;
    const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl(), {
      onPage(phase, input) {
        const isPayWrite = input.card?.headline?.startsWith('PAY ') && !input.card?.rows?.some(([label, value]) => label === 'Approval' && value === 'Pay');
        if (phase === 'prepare' && !sampleCard && isPayWrite) sampleCard = input.card;
      },
    });
    const paid = await world.pay(anchored);
    assert.equal(paid.value?.status, 'settled_verified');
    assert.ok(sampleCard, 'captured real payment write card');

    for (const marker of [MARKERS.KILL, MARKERS.STOP, MARKERS.KEYS]) {
      await t.test(`marker ${marker}`, async t2 => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-page-stop-')));
        const stateDir = join(dir, 'state');
        const keyDir = join(dir, 'keys');
        mkdirSync(stateDir, { mode: 0o700 });
        mkdirSync(keyDir, { mode: 0o700 });
        const keystorePath = join(keyDir, 'buyer.keystore');
        writeFileSync(keystorePath, '{}');
        t2.after(() => rmSync(dir, { recursive: true, force: true }));
        const markers = {
          [MARKERS.KILL]: join(stateDir, 'KILL'),
          [MARKERS.STOP]: join(stateDir, 'STOP'),
          [MARKERS.KEYS]: join(keyDir, 'KILL'),
        };
        const guards = createGuards({ stateDir, keystorePath });
        const page = createPageApproval({ now: Date.now });
        t2.after(() => page.close());
        const handle = await page.prepare({ card: sampleCard, expiresAt: Date.now() + 60_000, stopped: () => guards.stopCheck() });
        handle.activate();
        const openResp = await nativeFetch(handle.url);
        assert.equal(openResp.status, 200);
        writeFileSync(markers[marker], '');
        const post = await settle(nativeFetch(`${handle.url}/approve`, { method: 'POST', headers: { origin: new URL(handle.url).origin } }));
        assert.ok(post.code === 'TypeError' || post.value?.status === 404, `expected revoked 404 or closed listener, got ${post.code ?? post.value?.status}`);
        await assert.rejects(() => pageAnswer(handle.decision), { code: 'buyer_operation_refused' });
        await page.close();
      });
    }
  });

  test('missing or symlinked state directory stops the payment page and writes', async t => {
    for (const kind of ['missing', 'symlink']) {
      await t.test(kind, async t2 => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-state-dir-')));
        const realState = join(dir, 'real-state');
        const keyDir = join(dir, 'keys');
        mkdirSync(keyDir, { mode: 0o700 });
        const keystorePath = join(keyDir, 'buyer.keystore');
        writeFileSync(keystorePath, '{}');
        let stateDir = join(dir, 'absent-state');
        if (kind === 'symlink') {
          mkdirSync(realState, { mode: 0o700 });
          stateDir = join(dir, 'link-state');
          symlinkSync(realState, stateDir);
        }
        t2.after(() => rmSync(dir, { recursive: true, force: true }));
        const guards = createGuards({ stateDir, keystorePath });
        assert.deepEqual([guards.stopCheck(), guards.effectsStopped(), guards.effectsStoppedReason()], [true, true, 'kill']);
        const { world, anchored } = await openPayBarrierFromTemplate(t2, await getTpl(), {
          wrapStopped: () => () => guards.effectsStopped(),
        });
        const res = await world.pay(anchored);
        assert.ok(['writes_stopped', 'funded_purchase_unavailable'].includes(res.code), `unexpected code: ${res.code}`);
        assert.equal(world.pages.filter(p => p.kind === 'payment').length, 0);
        assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
      });
    }
  });

  test('unset, empty or unsubstituted DEMOS_STATE_DIR resolves to HOME/.demos-mcp and stops payment when marked', async t => {
    for (const [label, value] of [['unset', undefined], ['empty', ''], ['unsubstituted', '${DEMOS_STATE_DIR}']]) {
      await t.test(label, async t2 => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), 'pay-default-state-')));
        const defaultState = join(home, '.demos-mcp');
        const keyDir = join(home, 'keys');
        mkdirSync(defaultState, { mode: 0o700 });
        mkdirSync(keyDir, { mode: 0o700 });
        const keystorePath = join(keyDir, 'buyer.keystore');
        writeFileSync(keystorePath, '{}');
        const prevHome = process.env.HOME;
        process.env.HOME = home;
        t2.after(() => { process.env.HOME = prevHome; rmSync(home, { recursive: true, force: true }); });
        const env = {
          DACS_BUYER_WALLET_MODE: 'keystore',
          DEMOS_NETWORK: 'testnet',
          DEMOS_WALLET_MODE: 'purchase-only',
          DEMOS_MCP_ENABLE_WRITES: '1',
          DEMOS_DAILY_CAP_DEM: '1000',
          DEMOS_KEYSTORE: keystorePath,
          DEMOS_KEYSTORE_PASSPHRASE: 'TEST-default-state-passphrase',
          DEMOS_RPC_URL: 'https://rpc.example.invalid/',
          DACS_DIRECTORY_ORIGIN: 'https://directory.example.invalid',
          ...(value !== undefined ? { DEMOS_STATE_DIR: value } : {}),
        };
        const runtime = await createPurchaseRuntime(env, {
          now: Date.now,
          purchaseConfig: { trustedNode: { keys: [] }, approvalOrigin: 'https://buyer.example.invalid' },
        });
        assert.equal(runtime.config.stateDir, defaultState);
        const guards = createGuards({ stateDir: runtime.config.stateDir, keystorePath });
        assert.equal(guards.stopCheck(), false);
        writeFileSync(join(defaultState, 'STOP'), '');
        assert.equal(guards.stopCheck(), true);
        const { world, anchored } = await openPayBarrierFromTemplate(t2, await getTpl(), {
          wrapStopped: () => () => guards.effectsStopped(),
        });
        const res = await world.pay(anchored);
        assert.ok(['writes_stopped', 'funded_purchase_unavailable'].includes(res.code), `unexpected code: ${res.code}`);
        assert.equal(world.pages.filter(p => p.kind === 'payment').length, 0);
        assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
      });
    }
  });
});

describe('payment event order and step registration checks', () => {
  test('one payment runs in exact order from Approval 2 through send and step cleanup', async t => {
    const order = [];
    const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl(), {
      onOpenStep(step) { if (step.approval === 2) order.push('openStepSession'); },
      onCloseStep(step) { if (step.approval === 2) order.push('wallet.close'); },
    });
    const track = (name, extra) => world.on(name, (run, ...args) => { extra?.(...args); order.push(name); return run(); });
    track('lane.coverage');
    world.on('lane.registerStep', (run) => {
      order.push('lane.registerStep');
      const handle = run();
      return { ...handle, release: () => { order.push('registration.release'); return handle.release(); } };
    });
    world.on('guard.beginStep', (run) => {
      order.push('guard.beginStep');
      const handle = run();
      return { ...handle, end: () => { order.push('guarded.end'); return handle.end(); } };
    });
    track('guard.requireOpenApproval');
    track('service.approve');
    track('lane.bindReservedWrite');
    track('wallet.preparePaidWrite');
    track('page.prepare');
    track('guard.recordPreparedWrite');
    track('wallet.authorizePaidWrite');
    track('guard.claimPreparedWrite');
    track('service.nativePaymentLane');
    track('guard.finalCheck');
    track('lane.egressAllowed');
    track('wallet.request');
    track('service.reportWalletResult');

    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');

    const first = name => order.indexOf(name);
    const last = name => order.lastIndexOf(name);
    assert.ok(first('lane.coverage') >= 0, 'lane.coverage reached');
    assert.ok(first('lane.coverage') < first('lane.registerStep'));
    assert.ok(first('lane.registerStep') < first('guard.beginStep'));
    assert.ok(first('guard.beginStep') < first('guard.requireOpenApproval'));
    assert.ok(first('guard.requireOpenApproval') < first('openStepSession'));
    assert.ok(first('openStepSession') < first('service.approve'));
    assert.ok(first('service.approve') < last('lane.bindReservedWrite'));
    assert.ok(last('lane.bindReservedWrite') < first('wallet.preparePaidWrite'));
    assert.ok(first('wallet.preparePaidWrite') < last('page.prepare'));
    assert.ok(last('page.prepare') < first('guard.recordPreparedWrite'));
    assert.ok(first('guard.recordPreparedWrite') < first('wallet.authorizePaidWrite'));
    assert.ok(first('wallet.authorizePaidWrite') < first('guard.claimPreparedWrite'));
    assert.ok(first('guard.claimPreparedWrite') < first('service.nativePaymentLane'));
    assert.ok(first('service.nativePaymentLane') < last('guard.finalCheck'));
    assert.ok(last('wallet.request') < last('guard.finalCheck'), 'guard.finalCheck runs inside wallet.request before egress');
    assert.ok(last('guard.finalCheck') < last('lane.egressAllowed'));
    assert.ok(last('lane.egressAllowed') < first('service.reportWalletResult'));
    assert.ok(last('wallet.request') < last('wallet.close'));
    assert.ok(last('wallet.close') < last('guarded.end'));
    assert.ok(last('guarded.end') < last('registration.release'));

    const payBind = world.argsOf('lane.bindReservedWrite').find(([, req]) => req.stage === 'payment');
    const handoffEvt = world.readers.history(anchored.id).findLast(e => e.type === 'payment_handoff');
    assert.equal(payBind[1].reservedWriteId, `dem-transfer:${world.address}:${handoffEvt.data.expectedNonce}`);
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 1, 1]);
    await world.close();
    assert.deepEqual(
      statesOf(await world.records(), 'native'),
      ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-acknowledged'],
    );
  });

  test('dropping stillCovers on a staged payment step refuses before approval check or opener', async t => {
    const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl(), {
      wrapWalletFor(real, lockOwner, step) {
        if (step.approval === 2) {
          const without = { ...step };
          delete without.stillCovers;
          return real(lockOwner, without);
        }
        return real(lockOwner, step);
      },
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value?.outcome?.code, 'purchase_reservation_invalid');
    assert.equal(world.count('guard.requireOpenApproval'), 0);
    assert.equal(world.events.filter(e => e.name === 'openStepSession' && e.args[0]?.approval === 2).length, 0);
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
  });

  test('refusing registration before the payment claim is saved keeps the payment for a fresh preview', async t => {
    let released = false;
    const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl());
    world.on('lane.egressAllowed', (run, req) => {
      if (req.stage === 'payment' && world.count('guard.claimPreparedWrite') === 1 && !released) {
        released = true;
        throw Object.assign(new Error('purchase_reservation_invalid'), { code: 'purchase_reservation_invalid' });
      }
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(released, true, 'reached in-pass egress check');
    assert.equal(res.code, null, res.message);
    assert.notEqual(res.value.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    const saved = await world.saved(anchored.id);
    // No claim was saved. The next step needs a fresh preview to claim this approval.
    assert.deepEqual([res.value.outcome.code, saved.entry.payment, saved.slots['2:payment'].writeState,
      saved.approval2.closed, world.count('service.cancel')], ['purchase_reservation_invalid', 'approved', 'approved', false, 0]);
    checkAfterOrder(saved, ['payment']);
  });

  test('releasing payment registration at confirmTx keeps the payment held and the order charged after one signature', async t => {
    const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl());
    const effects = () => [world.sigs.transactions, world.node.confirms, world.node.broadcasts];
    let registration, atRelease;
    world.on('lane.registerStep', run => {
      registration = run();
      return registration;
    });
    world.on('guard.finalCheck', (run, { phase }) => {
      const result = run();
      if (phase === 'confirmTx') {
        atRelease = effects();
        registration.release();
      }
      return result;
    });
    const res = await world.pay(anchored);
    assert.deepEqual(atRelease, [1, 0, 0]);
    assert.deepEqual(effects(), [1, 0, 0]);
    checkAfterOrder(await world.saved(anchored.id), ['payment']);
    assert.equal(res.code, null, res.message);
    assert.notEqual(res.value.status, 'settled_verified');
  });
});

describe('payment identity pin checks through a real server process', () => {
  test('mainnet, self-made and refused chain identity after an approved order reach zero payment signatures or sends', async t => {
    // Seed a real Start purchase with the approved record and stop right when Approval 2 opens
    // so the saved purchase stays awaiting_approval with anchorReceipt and zero payment sends.
    const seed = await createFactoryWorld(t, {
      answer({ number, world: current }) {
        if (number === 3) {
          current.raise(MARKERS.STOP);
          return 'leave';
        }
        return 'approve';
      },
    });
    const seedCall = await seed.serverTools();
    const started = read(await seedCall('dacs_buy', seed.request));
    await Promise.allSettled(seed.visits);
    const purchaseId = started.purchaseId ?? read(await seedCall('dacs_buy', seed.request)).purchaseId;
    assert.match(String(purchaseId), /^pur_/, JSON.stringify(started));
    const seededStatus = read(await seedCall('dacs_purchase_status', { purchaseId }));
    assert.equal(seededStatus.status, 'awaiting_approval', JSON.stringify(seededStatus));
    assert.deepEqual([seed.sigs.transactions, seed.node.broadcasts], [1, 1], 'only the Start anchor CREATE was signed and sent');
    await seed.closeServer();
    seed.clear(MARKERS.STOP);
    const saved = seed.saved();
    const savedFile = join(seed.dir, 'saved.json');
    writeFileSync(savedFile, JSON.stringify(saved));

    for (const [name, [file, code]] of Object.entries(OTHERS)) {
      await t.test(`restarted server reads the ${name} record after Start`, async t2 => {
        const { TP1_APPROVED_IDENTITY_RECORD: record } = await import(`../fixtures/${file}`);
        const env = { ...process.env, NODE_ENV: 'test', DACS_TEST_PIN_RECORD: name };
        delete env.NODE_TEST_CONTEXT;
        const { stdout } = await promisify(execFile)(process.execPath, [PAY_PIN_CHILD, savedFile, purchaseId], {
          env,
          signal: t2.signal,
          timeout: 120_000,
        });
        const { values, answers } = JSON.parse(stdout);
        const { network, chainIdentity, pinVersion, provenance: { documentation } } = record;
        assert.deepEqual(values, { network, chainIdentity, pinVersion, blockZeroUnavailable: 'literal-error', documentation });
        for (const [label, reply] of [['approved', answers.approved], ['own', answers.own]]) {
          assert.equal(reply.isError, true, `${name} ${label} must refuse (${reply.code})`);
          assert.equal(reply.links, 0, `${name} ${label} must show zero payment pages`);
          assert.deepEqual(reply.effects, NOTHING, `${name} ${label} must sign, confirm, broadcast and send nothing`);
          assert.deepEqual(reply.statusRead, { isError: false, purchaseId, status: 'awaiting_approval' });
        }
        assert.deepEqual(answers.approved.parts, []);
        assert.deepEqual(answers.own.parts, ['createKeystoreWalletActions']);

        const asked = [];
        const options = {
          local: { endpoint: 'https://node.example.invalid/', transportAuthority: 'pay-pin-test', connectionId: 'one' },
          readAuthority: async () => { asked.push(name); },
        };
        await assert.rejects(bindTp1Profile({ record, ...options }), { code });
        await assert.rejects(bindStdioTestnet({ record, ...options }), { name: 'TypeError', message: 'binding_options_invalid' });
        assert.deepEqual(asked, []);
      });
    }

    await t.test('node answers with another chain after Start', async t2 => {
      const cloneDir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-pin-refused-')));
      cpSync(saved.dir, cloneDir, { recursive: true, filter: src => !/(?:^|\/)holders(?:\/|$)|(\.lock|lease|\.wal|\.shm)$/i.test(src) });
      const chmodTree = root => {
        chmodSync(root, 0o700);
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory()) chmodTree(join(root, entry.name));
        }
      };
      chmodTree(cloneDir);
      const w = await createFactoryWorld(t2, { from: { ...saved, dir: cloneDir } });
      const baseConfirms = w.node.confirms;
      const baseBroadcasts = w.node.broadcasts;
      w.node.chain = OTHER_CHAIN;
      const call = await w.serverTools();
      const buyReply = await call('dacs_buy', w.request);
      assert.deepEqual([buyReply.isError, read(buyReply).code], [true, 'testnet_admission_refused']);
      assert.deepEqual(Object.keys(observed.calls), []);
      assert.equal(w.links.length, 0);
      assert.deepEqual({
        messages: w.sigs.messages,
        transactions: w.sigs.transactions,
        confirms: w.node.confirms - baseConfirms,
        broadcasts: w.node.broadcasts - baseBroadcasts,
        requests: w.sellers.reduce((sum, { requests }) => sum + requests.length, 0),
      }, NOTHING);
      const status = read(await call('dacs_purchase_status', { purchaseId }));
      assert.deepEqual([status.purchaseId, status.status], [purchaseId, 'awaiting_approval']);
      await later(20);
      assert.equal(w.links.length, 0);
    });
  });

  test('declining the payment page cancels with accountId and operationId and sends nothing', async t => {
    const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl(), {
      answer(shown) { return shown.kind === 'payment' ? 'deny' : 'approve'; },
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.notEqual(res.value?.status, 'settled_verified');
    const cancels = world.argsOf('service.cancel');
    assert.ok(cancels.length >= 1, 'service.cancel was called on payment decline');
    assert.deepEqual(cancels.at(-1), [{ accountId: world.accountId, operationId: anchored.id }]);
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
  });

  test('removing a stop marker after it revoked the payment page never sends anything automatically', async t => {
    let triggered = false;
    const { world, anchored } = await openPayBarrierFromTemplate(t, await getTpl(), {
      answer(shown, current) {
        if (shown.kind === 'payment' && !triggered) {
          triggered = true;
          current.raise(MARKERS.STOP);
        }
        return 'approve';
      },
    });
    const res = await world.pay(anchored);
    assert.equal(triggered, true);
    assert.deepEqual([res.value?.outcome?.class, res.value?.outcome?.code, res.value?.outcome?.reason], ['held', 'writes_stopped', 'kill'], JSON.stringify(res.value?.outcome));
    world.clear(MARKERS.STOP);
    await later(100);
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    const saved = await world.saved(anchored.id);
    assert.equal(saved.entry.payment, 'approved');
    assert.deepEqual([res.value.outcome.cause, saved.approval2.closed, world.count('service.cancel')], ['writes_stopped', false, 0]);
    checkAfterOrder(saved, ['payment']);
  });
});
