// Real-factory purchase start tests: createPurchaseFactory -> factory.get() -> adapter.buy() through Approval 1,
// the authenticated seller exchange, the CREATE approval page, broadcast/readback and seller commitment, with every
// member of dacsProtocol built by the factory itself. Also covers client disconnect and stopWithClient wiring.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, mkdirSync, openSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');

// The world comes first: its hooks have to be in place before the client is loaded.
const { createFactoryWorld, nativeFetch, PASSPHRASE, settle } = await import('../helpers/factory-world.mjs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createPurchaseFactory } = await import('../../src/runtime.mjs');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
const { noteRefusal, toToolResult } = await import('../../src/seller-output.mjs');
const { stopWithClient } = await import('../../src/server.mjs');
const { KEPT } = await import('../helpers/start-checks.mjs');
const { expectResult } = await import('../helpers/tool-client.mjs');

const NO_PASSWORD = {
  code: 'keystore_passphrase_unavailable',
  message: 'The password of your keystore could not be read. Name a file that only you can read (chmod 600) in DEMOS_KEYSTORE_PASSPHRASE_FILE, or set DEMOS_KEYSTORE_PASSPHRASE, and restart the server. The refused step opened no wallet and sent nothing.',
};
/** Put this text into a fresh file with exactly these permissions. */
function putFile(path, text, mode = 0o600) {
  rmSync(path, { recursive: true, force: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}
/** Everything this process writes from now on, as `{stdout, stderr}`. It is still written. The test runner writes its own messages to stdout. */
function watchOutput(t) {
  const seen = { stdout: '', stderr: '' };
  for (const name of Object.keys(seen)) {
    const { write } = process[name];
    t.mock.method(process[name], 'write', function written(chunk, ...rest) { seen[name] += Buffer.from(chunk); return Reflect.apply(write, this, [chunk, ...rest]); });
  }
  return seen;
}

test('a real purchase runs through createPurchaseFactory up to the recorded Agreement with no test-supplied dacsProtocol members', async t => {
  const w = await createFactoryWorld(t);
  const built = await w.factory.get();
  assert.equal(w.factory.built(), true);
  assert.deepEqual(Object.keys(built), ['adapter', 'reconciliation', 'readers']);

  const answer = await settle(built.adapter.buy(w.request));
  await Promise.allSettled(w.visits);

  assert.equal(answer.code, null, answer.message);
  const view = answer.value;
  const op = built.readers.operation(view.purchaseId);
  assert.equal(view.status, 'awaiting_approval', JSON.stringify(view));
  assert.equal(view.outcome.class, 'progress', JSON.stringify(view));
  assert.equal(op.status, 'awaiting_approval');
  assert.ok(op.state.protocol.agreement?.anchorReceipt, 'Agreement CREATE receipt is recorded');
  assert.ok(op.state.protocol.sellerReceipt, 'seller commitment receipt is recorded');
  assert.equal(w.sigs.transactions, 1, 'exactly one CREATE transaction signed');
  assert.equal(w.node.confirms, 1);
  assert.equal(w.node.broadcasts, 1);
  assert.ok(w.seller.requests.includes(DACS_SELLER_HTTP_PATHS.context), 'seller context step succeeded');
  assert.ok(w.node.proofs.length >= 1, 'enrollment proof was verified through the factory');
  // Continuation point for Approval 2 and payment once wired:
  // resume from view.purchaseId through Approval 2 and payment settlement.

  await w.factory.close();
  assert.equal(w.factory.built(), false);
  assert.equal(readdirSync(w.dir).includes('buyer.keystore.purchase-lock'), false);
});

test('factory.get() builds to completion and factory.close() closes every opened resource so a fresh factory can reopen', async t => {
  const w = await createFactoryWorld(t);
  const built = await w.factory.get();
  assert.equal(w.factory.built(), true);
  assert.deepEqual(Object.keys(built), ['adapter', 'reconciliation', 'readers']);
  const files = readdirSync(w.dir);
  assert.ok(files.includes('buyer.keystore.purchases.sqlite'), 'purchase store opened');
  assert.ok(files.includes('buyer.keystore.wallet-journal.sqlite'), 'wallet journal opened');
  assert.equal(files.includes('buyer.keystore.purchase-lock'), false, 'no stray lock after get()');

  await w.factory.close();
  assert.equal(w.factory.built(), false);
  assert.equal(readdirSync(w.dir).includes('buyer.keystore.purchase-lock'), false);
  await assert.rejects(w.port.ready(), { code: 'purchase_composition_closed' });

  // A fresh factory over the same keystore and state reopens the store and wallet journal cleanly.
  const cfg2 = Object.freeze({ ...w.purchaseConfig });
  const factory2 = createPurchaseFactory(cfg2, {
    fetchImpl: globalThis.fetch,
    directoryFetchImpl: async () => { throw new Error('unexpected directory call'); },
    chainFetchImpl: globalThis.fetch,
    clock: w.clock,
    stepFeeCeilings,
    disconnect: new AbortController(),
    stopWithClient,
    exit: () => assert.fail('unexpected exit'),
  });
  t.after(() => factory2.close());
  await factory2.get();
  assert.equal(factory2.built(), true);
  await factory2.close();
  assert.equal(factory2.built(), false);
  assert.equal(readdirSync(w.dir).includes('buyer.keystore.purchase-lock'), false);
});

test('when the client leaves after a yes, no later step runs and an uncertain send stays uncertain with amount held', async t => {
  await t.test('client leaves after yes on Approval 1: no further signature or send', async t => {
    const w = await createFactoryWorld(t, {
      onPagePrepared(handle, input, disconnect) {
        if (input.card.headline.startsWith('START')) {
          handle.decision.then(ans => { if (ans === true) disconnect.abort(); }, () => {});
        }
      },
    });
    const built = await w.factory.get();
    const answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);

    // After Approval 1 resolves 'approved', disconnect aborts before any signature or seller request.
    if (answer.code !== null) {
      assert.equal(answer.code, 'writes_stopped');
    } else {
      assert.equal(answer.value.outcome.code, 'writes_stopped');
    }
    assert.equal(w.sigs.messages, 0, 'no message signed after disconnect');
    assert.equal(w.sigs.transactions, 0, 'no transaction signed after disconnect');
    assert.equal(w.node.confirms, 0);
    assert.equal(w.node.broadcasts, 0);
    assert.deepEqual(w.seller.requests, []);
  });

  await t.test('client leaves after yes on the CREATE page: no CREATE signature and no send', async t => {
    const w = await createFactoryWorld(t, {
      onPagePrepared(handle, input, disconnect) {
        if (!input.card.headline.startsWith('START')) {
          handle.decision.then(ans => { if (ans === true) disconnect.abort(); }, () => {});
        }
      },
    });
    const built = await w.factory.get();
    const answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);

    assert.equal(answer.code, null, answer.message);
    const op = built.readers.operation(answer.value.purchaseId);
    assert.equal(answer.value.outcome.class, 'held', JSON.stringify({ view: answer.value, attempts: op.state.protocol.attempts }));
    assert.equal(answer.value.outcome.code, 'writes_stopped', JSON.stringify(answer.value));
    assert.equal(w.sigs.transactions, 0, 'CREATE must not be signed after disconnect');
    assert.equal(w.node.confirms, 0);
    assert.equal(w.node.broadcasts, 0);
    // Both stages remain reserved (not treated as released/unsent during a stop).
    const debits = w.budgetLedger().keyedAll().filter(r => r.purchaseId === answer.value.purchaseId);
    assert.deepEqual(debits.filter(r => !r.released).map(r => r.stage).sort(), ['anchor', 'payment']);
  });

  await t.test('client leaves after the send: no further signature, outcome stays unknown, amount stays held', async t => {
    let w;
    w = await createFactoryWorld(t, {
      nodeMode: 'lost',
      onBroadcast() {
        // Client disconnects right after broadcastTx was sent and the reply is lost.
        w.disconnect.abort();
      },
    });
    const built = await w.factory.get();
    const answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);

    assert.equal(answer.code, null, answer.message);
    const view = answer.value;
    assert.equal(view.outcome.class, 'unknown', JSON.stringify(view));
    assert.notEqual(view.outcome.class, 'refused');
    assert.equal(view.status, 'agreement_pending');
    assert.equal(w.sigs.transactions, 1, 'no second transaction signed');
    assert.equal(w.node.broadcasts, 1);
    // Seller commitment was never called after the lost send and disconnect.
    assert.equal(w.seller.requests.includes(DACS_SELLER_HTTP_PATHS.commitments), false);
    const op = built.readers.operation(view.purchaseId);
    assert.equal(op.status, 'agreement_pending');
    assert.equal(op.state.protocol.walletAnchorClaimed, true);
    const debits = w.budgetLedger().keyedAll().filter(r => r.purchaseId === view.purchaseId);
    assert.deepEqual(debits.filter(r => !r.released).map(r => r.stage).sort(), ['anchor', 'payment']);
  });
});

test('a client that leaves right after a wallet signature stops the next request to the seller', async t => {
  for (const number of [1, 2, 3, 4]) await t.test(`message signature ${number}`, async t => {
    let asked = null;
    const w = await createFactoryWorld(t, { onMessageSigned(count) { if (count === number) { asked = [...w.seller.requests]; w.disconnect.abort(); } } });
    const built = await w.factory.get(), answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.ok(asked, 'the wallet signed');
    assert.deepEqual(w.seller.requests, asked, 'the seller gets no further request');
    assert.deepEqual([w.sigs.messages, w.sigs.transactions, w.node.confirms, w.node.broadcasts], [number, 0, 0, 0]);
    // The wallet asks for the stop once more before it hands a signature over, so this one stays with it.
    assert.deepEqual([answer.value?.outcome.code, answer.value?.message], ['wallet_signature_refused', KEPT], inspect(answer));
  });
});

const named = { fileOf: ({ dir }) => join(dir, 'unlock'), settings: file => ({ DEMOS_KEYSTORE_PASSPHRASE_FILE: file }) };
for (const [name, { isDefaultKeystore = false, fileOf, settings }] of Object.entries({
  'the file that is named': named,
  'the default file beside the default keystore': { isDefaultKeystore: true, fileOf: ({ stateDir }) => join(stateDir, 'wallet.passphrase'), settings: () => ({}) },
})) {
  test(`a purchase opens its wallet with the password that is in ${name} when the wallet opens`, async t => {
    const output = watchOutput(t), EARLIER = 'TEST-an-earlier-password', put = (file, text) => putFile(file, text + '\n');
    let file;
    const w = await createFactoryWorld(t, {
      isDefaultKeystore,
      password(folders) { put(file = fileOf(folders), EARLIER); return settings(file); },
      // The checks before the first approval find another password, so a kept one would not open the wallet.
      answer({ kind }) { if (kind === 'start') put(file, PASSPHRASE); return 'approve'; },
    });
    const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.equal(answer.code, null, answer.message);
    assert.equal(answer.value.status, 'awaiting_approval', JSON.stringify(answer.value));
    assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [1, 1], 'the wallet opened and signed one CREATE');
    await w.factory.close();
    const everything = output.stdout + output.stderr + inspect(answer, { depth: Infinity });
    for (const secret of [PASSPHRASE, EARLIER]) assert.ok(!everything.includes(secret), 'the password is nowhere');
  });
}

/** The wallet did not open after the first approval: the purchase ended, and the ledger freed both of its stages. */
function assertEndedUnopened(w, answer, code) {
  const view = answer.value;
  assert.deepEqual([answer.code, view?.outcome, view?.status, view?.next], [null, { class: 'refused', code, retry: 'explicit-new', transportInvoked: false }, 'cancelled', 'none'], inspect(answer));
  const debits = w.budgetLedger().keyedAll().filter(row => row.purchaseId === view.purchaseId);
  assert.deepEqual(debits.map(row => [row.stage, row.released]).sort(), [['anchor', true], ['payment', true]]);
  assert.doesNotMatch(view.message, /still counts/);
}

test('a factory keeps no password: when the file goes away during the approval, the next wallet does not open', async t => {
  let file;
  const w = await createFactoryWorld(t, {
    password: folders => { putFile(file = named.fileOf(folders), PASSPHRASE); return named.settings(file); },
    // The second page belongs to the first wallet. Its no ends the first purchase, so that another one may begin on the third.
    answer({ number }) { if (number === 3) rmSync(file); return number === 2 ? 'deny' : 'approve'; },
  });
  const { adapter } = await w.factory.get(), first = await settle(adapter.buy(w.request)), signed = w.sigs.messages;
  assert.ok(signed > 0, `the first wallet opened: ${inspect(first)}`);
  const second = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  await Promise.allSettled(w.visits);
  assertEndedUnopened(w, second, NO_PASSWORD.code);
  assert.deepEqual([w.links.length, w.sigs.messages, w.sigs.transactions], [3, signed, 0], 'the second purchase was approved and signed nothing');
});

test('with both sources set the setting is used, right or wrong, as the other server does', async t => {
  const both = (setting, inFile) => ({ dir }) => {
    putFile(join(dir, 'unlock'), inFile);
    return { DEMOS_KEYSTORE_PASSPHRASE: setting, DEMOS_KEYSTORE_PASSPHRASE_FILE: join(dir, 'unlock') };
  };
  const buy = async password => {
    const w = await createFactoryWorld(t, { password }), answer = await settle((await w.factory.get()).adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    await w.factory.close();
    t.mock.restoreAll();
    return { w, answer, code: answer.code, signed: w.sigs.transactions, text: inspect(answer, { depth: Infinity }) };
  };
  const right = await buy(both(PASSPHRASE, 'TEST-another-password'));
  assert.deepEqual([right.code, right.signed], [null, 1]);
  const wrong = await buy(both('TEST-another-password', PASSPHRASE));
  assertEndedUnopened(wrong.w, wrong.answer, 'keystore_unlock_failed');
  assert.deepEqual([wrong.w.links.length, wrong.signed, wrong.w.sigs.messages, wrong.w.seller.requests], [1, 0, 0, []], 'one approval, and nothing was signed or sent');
  for (const { text } of [right, wrong]) for (const secret of [PASSPHRASE, 'TEST-another-password']) assert.ok(!text.includes(secret));
});

test('a password that cannot be read refuses before any approval and before anything is reserved, and nothing shows the password or its file', async t => {
  const ends = [];
  t.after(() => ends.forEach(end => closeSync(end)));
  const broken = {
    'no file': () => {},
    'an empty file': file => putFile(file, ''),
    'a file with only a line end': file => putFile(file, '\n'),
    ...Object.fromEntries([0o640, 0o620, 0o610, 0o604, 0o602, 0o601].map(mode => [`a file with mode ${mode.toString(8)}`, file => putFile(file, PASSPHRASE, mode)])),
    'a file that its owner cannot read': file => putFile(file, PASSPHRASE, 0o000),
    'a folder': file => mkdirSync(file, { mode: 0o700 }),
    'a link to nothing': (file, target) => symlinkSync(target, file),
    'a link to a file that others can read': (file, target) => { putFile(target, PASSPHRASE, 0o644); symlinkSync(target, file); },
    'a link to a private file': (file, target) => { putFile(target, PASSPHRASE); symlinkSync(target, file); },
    // Its other end stays open, so that any opening returns here, also one that waits.
    'a pipe': file => { execFileSync('mkfifo', ['-m', '600', file]); ends.push(openSync(file, constants.O_RDWR | constants.O_NONBLOCK)); },
    'a file that is too large': file => putFile(file, PASSPHRASE + '\n'.repeat(4096)),
  };
  for (const [name, put] of Object.entries(broken)) await t.test(name, async t => {
    const output = watchOutput(t), errors = [];
    let file;
    const w = await createFactoryWorld(t, { password: ({ dir }) => ({ DEMOS_KEYSTORE_PASSPHRASE_FILE: file = join(dir, 'unlock') }) }), target = join(w.dir, 'target');
    const clear = () => { for (const path of [file, target]) rmSync(path, { recursive: true, force: true }); };
    const untouched = (before, when) => {
      assert.equal(w.budgetLedger().remainingToday(), before, `${when}: the daily limit is unchanged`);
      assert.deepEqual(w.budgetLedger().keyedAll(), [], `${when}: nothing is reserved`);
      assert.deepEqual([w.links.length, w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests], [0, { messages: 0, transactions: 0 }, 0, 0, []], `${when}: nobody was asked, and nothing was signed or sent`);
    };
    const refused = async (run, when) => {
      const before = w.budgetLedger().remainingToday(), { code, error } = await settle(run());
      assert.equal(code, NO_PASSWORD.code, `${when}: ${inspect(error)}`);
      assert.deepEqual([error.message, 'cause' in error], [NO_PASSWORD.code, false], when);
      errors.push(error);
      untouched(before, when);
    };
    clear(); put(file, target);
    await refused(() => w.factory.get(), 'building');
    assert.equal(w.factory.built(), false);

    // The same factory builds once the file can be read. A later purchase checks the file again.
    clear(); putFile(file, PASSPHRASE);
    const { adapter } = await w.factory.get();
    clear(); put(file, target);
    await refused(() => adapter.buy(w.request), 'buying');

    // The tool gives the fixed text and leaves one line with the code on stderr.
    const met = [], tools = createPurchaseTools(adapter, error => { met.push(error); noteRefusal('dacs_buy', error, 'call'); });
    const before = w.budgetLedger().remainingToday(), written = output.stderr.length, { result, isError } = await tools.buy(w.request), answer = toToolResult('dacs_buy', result, { isError });
    assert.deepEqual([result, isError], [NO_PASSWORD, true]);
    expectResult(answer, NO_PASSWORD, true);
    assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${NO_PASSWORD.code} at call\n`);
    assert.deepEqual(met.map(error => [error.code, error.message, 'cause' in error]), [[NO_PASSWORD.code, NO_PASSWORD.code, false]], inspect(met));
    untouched(before, 'through the tool');
    const everything = output.stdout + output.stderr + JSON.stringify(answer) + inspect([errors, met, result], { depth: Infinity, showHidden: true });
    for (const secret of [PASSPHRASE, file, target]) assert.ok(!everything.includes(secret), secret);
  });
  await t.test('through the tools of the real server', async t => {
    const output = watchOutput(t);
    let file;
    const w = await createFactoryWorld(t, { password: ({ dir }) => ({ DEMOS_KEYSTORE_PASSPHRASE_FILE: file = join(dir, 'unlock') }) });
    broken['a file with mode 640'](file);
    const call = await w.serverTools(), before = w.budgetLedger().remainingToday(), written = output.stderr.length, answer = await call('dacs_buy', w.request);
    expectResult(answer, NO_PASSWORD, true);
    assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${NO_PASSWORD.code} at call\n`);
    assert.deepEqual([w.budgetLedger().remainingToday(), w.budgetLedger().keyedAll()], [before, []], 'nothing is reserved');
    assert.deepEqual([w.links.length, w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests], [0, { messages: 0, transactions: 0 }, 0, 0, []], 'nobody was asked, and nothing was signed or sent');
    const everything = output.stdout + output.stderr + JSON.stringify(answer);
    for (const secret of [PASSPHRASE, file]) assert.ok(!everything.includes(secret), secret);
  });
});

test('only a new purchase needs the password, and a stop file is answered first', async t => {
  let file;
  const w = await createFactoryWorld(t, { password: folders => { putFile(file = named.fileOf(folders), PASSPHRASE); return named.settings(file); } });
  const { adapter } = await w.factory.get(), first = await settle(adapter.buy(w.request)), another = { ...w.request, newPurchase: true };
  await Promise.allSettled(w.visits);
  assert.equal(first.value?.status, 'awaiting_approval', inspect(first));
  rmSync(file);
  const repeat = await settle(adapter.buy(w.request));
  assert.deepEqual([repeat.code, repeat.value?.purchaseId, repeat.value?.status], [null, first.value.purchaseId, 'awaiting_approval'], 'the saved purchase is only read');
  assert.equal((await settle(adapter.buy(another))).code, NO_PASSWORD.code);
  writeFileSync(join(w.stateDir, 'STOP'), '');
  assert.equal((await settle(adapter.buy(another))).code, 'writes_stopped');
  assert.equal(w.links.length, 2, 'nobody was asked again');
});

test('runtime wires stopWithClient onto the approval page so a client disconnect ends an open page without approval', async t => {
  let stopWithClientCalls = 0, wrappedPrepareCalls = 0, seenSignal = null;
  const w = await createFactoryWorld(t, {
    wrapStopWithClient(wrapped, _rawPage, signal) {
      stopWithClientCalls++;
      seenSignal = signal;
      return {
        ...wrapped,
        prepare(input) {
          wrappedPrepareCalls++;
          return wrapped.prepare(input);
        },
      };
    },
    answer({ link, disconnect }) {
      // Client disconnects while Approval 1 page is open and unanswered, then an attempt to approve arrives late.
      return (async () => {
        disconnect.abort();
        await nativeFetch(`${link}/approve`, { method: 'POST', headers: { origin: new URL(link).origin } }).catch(() => {});
        return 'leave';
      })();
    },
  });
  const built = await w.factory.get();
  const answer = await settle(built.adapter.buy(w.request));
  await Promise.allSettled(w.visits);

  assert.equal(stopWithClientCalls, 1, 'createPurchaseFactory must wrap rawPage with seams.stopWithClient');
  assert.equal(seenSignal, w.disconnect.signal);
  assert.equal(wrappedPrepareCalls, 1, 'adapter must use the stopWithClient-wrapped page');
  assert.notEqual(answer.code, null, 'open page ended by client disconnect must refuse');
  assert.equal(w.sigs.messages, 0);
  assert.equal(w.sigs.transactions, 0);
  assert.equal(w.node.confirms, 0);
  assert.equal(w.node.broadcasts, 0);
  assert.deepEqual(w.seller.requests, []);
});
