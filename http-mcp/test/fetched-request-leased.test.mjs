// A fetched Agreement request whose signature permission was granted and never came back: the check of a fetched request reads the same
// proof for it, and everything short of the whole proof keeps it held. The chain, the delivery and the journal are scripted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFetchedRequestCheck } from '../src/sdk/fetched-request.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { NETWORK_INFO, signedTransfer } from './helpers/spent-request.mjs';

const ID = 'pur_TEST', PLANNED = 7, NETWORK = 'TEST-network', CHAIN = 'ab'.repeat(32), ADDRESS = 'stor-' + '1'.repeat(40), LOGICAL = 'dacs3:agreement:TEST';

/**
 * One purchase with a granted permission. `w.saved` is what outlives a restart, `w.start()` makes the check of one server over it,
 * `w.include()` puts another transaction of the wallet on the chain and `w.at` is the time.
 */
function world(options = {}) {
  const wallet = createEphemeralWallet();
  const request = { network: NETWORK, logicalAddress: LOGICAL, transaction: { content: { type: 'storageProgram', from: wallet.address, to: ADDRESS, nonce: PLANNED, chainIdentity: CHAIN, data: ['storageProgram', { operation: 'TEST' }] } } };
  const row = { operation_id: ID, delivery_id: 'TEST-delivery', wallet: wallet.address, request_bytes: Buffer.from(JSON.stringify(request)) };
  const w = { wallet, row, request, at: 1_000_000, opened: 0, closed: 0, reads: [], answers: {}, pins: { network: NETWORK, chainIdentity: CHAIN }, used: null, journal: [], results: [], stop: false,
    saved: { retired: false, ends: 0, proofs: [] } };
  w.include = (transaction = signedTransfer(wallet, PLANNED)) => { w.used = transaction; };
  const served = {
    getTransactionStatus: () => ({ state: 'included', blockNumber: 15, checkedThroughBlock: 20, resultCommittedInBlock: 16 }),
    getTxByHash: () => ({ ...w.used, blockNumber: 15, status: 'confirmed' }),
    getNetworkInfo: () => NETWORK_INFO,
    getStorageProof: () => ({ asOfBlock: 20, proofs: [{ storageAddress: ADDRESS, record: null }] }),
  };
  const answer = (name, usual) => { w.reads.push(name); return w.answers[name] ? w.answers[name](usual()) : usual(); };
  const source = () => ({ pins: w.pins, close: async () => { w.closed += 1; },
    chainReader: () => ({ findTransferAtNonce: async (address, nonce) => answer('findTransferAtNonce',
      () => (w.used && address === wallet.address && nonce === PLANNED ? { status: 'found', hash: w.used.hash } : { status: 'not-found' })) }),
    readRpc: async (_path, { params: [{ message }] }) => ({ result: 200, response: answer(message, served[message]) }) });
  const fetched = id => (id === ID && !w.saved.retired ? { row, jobId: 'TEST-job', request, wallet: wallet.address, signedTransaction: w.signedTransaction } : null);
  const delivery = {
    unsignedRequest: id => options.closed ? fetched(id) : null,
    leasedRequest: id => options.closed ? null : fetched(id),
    forOperation: () => ({ retirement: w.saved.retired ? 'retired' : null }), events: () => [], neverLeased: () => options.closed === true,
    retire({ operationId, hash, history, proof }) {
      assert.deepEqual([operationId, hash, history], [ID, null, []]);
      w.saved.proofs.push(proof);
      if (!proof?.nonce) return { state: 'pending-retirement' };
      if (!w.saved.retired) { w.saved.retired = true; w.saved.ends += 1; }
      return { state: 'retired' };
    },
    ...options.delivery,
  };
  w.start = () => createFetchedRequestCheck({ delivery, journalOf: () => ({ entries: async () => w.journal, withWalletLock: (_key, work) => work() }),
    recorderOf: () => ({ resultHistory: async () => w.results }), stopped: () => w.stop, now: () => w.at,
    openSource: async () => { w.opened += 1; if (w.away) throw new Error('TEST the node is away'); return source(); }, ...options.check });
  w.later = () => { w.at += 61_000; };
  return w;
}
const wholeProof = { nonce: { planned: PLANNED, transaction: { hash: undefined, blockNumber: 15 } }, absence: { storageAddress: ADDRESS, blockNumber: 20 } };
const proofOf = w => ({ ...wholeProof, nonce: { ...wholeProof.nonce, transaction: { ...wholeProof.nonce.transaction, hash: w.used.hash } } });

test('a permission whose answer was lost stays held until another transaction used the account number, and is freed once', async () => {
  const w = world(), check = w.start();
  assert.equal(await check.retireFetched(ID), false);
  assert.deepEqual([w.reads, w.saved.ends], [['findTransferAtNonce'], 0]);
  w.include();
  w.later();
  assert.equal(await check.retireFetched(ID), true);
  assert.deepEqual([w.saved.ends, w.saved.proofs], [1, [proofOf(w)]]);
  // Asked again it answers from the saved end and reads nothing.
  w.reads.length = 0;
  w.later();
  assert.deepEqual([await check.retireFetched(ID), w.reads, w.saved.ends], [true, [], 1]);
  assert.equal(w.closed, w.opened);
});

test('a page that closed tells the server nothing, and a server that started again reads the same proof', async () => {
  const w = world();
  assert.equal(await w.start().retireFetched(ID), false);
  // Another server over the same saved record: nothing of the first one is known to it.
  assert.equal(await w.start().retireFetched(ID), false);
  w.include();
  const last = w.start();
  assert.deepEqual([await last.retireFetched(ID), w.saved.ends], [true, 1]);
  assert.deepEqual([await w.start().retireFetched(ID), w.saved.ends], [true, 1]);
});

test('two checks at once read the chain once and free the wallet once', async () => {
  const w = world(), check = w.start();
  w.include();
  assert.deepEqual(await Promise.all([check.retireFetched(ID), check.retireFetched(ID)]), [true, true]);
  assert.deepEqual([w.opened, w.saved.ends], [1, 1]);
  // Two servers over one record each read for themselves, and the record ends once.
  const other = world(), [one, two] = [other.start(), other.start()];
  other.include();
  assert.deepEqual(await Promise.all([one.retireFetched(ID), two.retireFetched(ID)]), [true, true]);
  assert.equal(other.saved.ends, 1);
});

test('anything short of the whole proof keeps the wallet held', async t => {
  const cases = {
    'nothing used the number': () => {},
    'the history of the wallet cannot be read in full': w => { w.include(); w.answers.findTransferAtNonce = () => ({ status: 'unavailable' }); },
    'the node is of another network': w => { w.include(); w.pins = { ...w.pins, network: 'TEST-other' }; },
    'the node is of another chain': w => { w.include(); w.pins = { ...w.pins, chainIdentity: 'cd'.repeat(32) }; },
    'the request itself used the number': w => w.include(signedTransfer(w.wallet, PLANNED, { content: { to: ADDRESS, data: w.request.transaction.content.data } })),
    'the result of its block is not recorded': w => { w.include(); w.answers.getTransactionStatus = answer => ({ ...answer, resultCommittedInBlock: null }); },
    'something stands at the address of the request': w => { w.include(); w.answers.getStorageProof = answer => ({ ...answer, proofs: [{ storageAddress: ADDRESS, record: { owner: 'TEST' } }] }); },
    'the address was read before that block': w => { w.include(); w.answers.getStorageProof = answer => ({ ...answer, asOfBlock: 14 }); },
    'a read fails': w => { w.include(); w.answers.getTxByHash = () => { throw new Error('TEST the node read fails'); }; },
    'the wallet journal holds a signed copy': w => { w.include(); w.journal = [['lane', { stage: 'broadcast-started', approved: { logicalAddress: LOGICAL } }]]; },
    'a wallet result is stored': w => { w.include(); w.results = [{ state: 'submitted' }]; },
    'writes are stopped': w => { w.include(); w.stop = true; },
  };
  for (const [name, set] of Object.entries(cases)) await t.test(name, async () => {
    const w = world(), check = w.start();
    set(w);
    assert.equal(await check.retireFetched(ID), false);
    assert.deepEqual([w.saved.retired, w.saved.ends, w.saved.proofs.filter(Boolean)], [false, 0, []]);
  });
  await t.test('its delivery names no request with a granted permission', async () => {
    const w = world({ delivery: { leasedRequest: undefined } });
    w.include();
    assert.deepEqual([await w.start().retireFetched(ID), w.opened, w.saved.ends], [false, 0, 0]);
  });
});

test('a node that was away is asked again at a later check, never sooner than its pause and never by a timer', async t => {
  const timers = t.mock.method(globalThis, 'setTimeout'), intervals = t.mock.method(globalThis, 'setInterval');
  const w = world(), check = w.start();
  w.include();
  w.away = true;
  // The pauses grow to one minute: 2, 4, 8, 16, 32, 60, 60 seconds.
  for (const seconds of [2, 4, 8, 16, 32, 60, 60]) {
    const opened = w.opened;
    assert.equal(await check.retireFetched(ID), false);
    assert.equal(w.opened, opened + 1);
    w.at += seconds * 1000 - 1;
    assert.equal(await check.retireFetched(ID), false);
    assert.equal(w.opened, opened + 1, `the node is not asked before ${seconds} seconds`);
    w.at += 1;
  }
  w.away = false;
  assert.deepEqual([await check.retireFetched(ID), w.saved.ends], [true, 1]);
  assert.deepEqual([timers.mock.callCount(), intervals.mock.callCount()], [0, 0]);
});

test('a signed order that ran out of its window counts only with every part of that proof', async t => {
  const whole = { network: NETWORK, chainIdentity: CHAIN, referenceBlock: 100, windowBlocks: 50, marginBlocks: 10, closingBlock: { number: 160, checked: true }, readFrom: 100, readThrough: 160, gaps: 0, holdsOrder: false };
  const tryWith = async (proof, options = {}) => {
    const asked = [], w = world({ closed: !options.leased, delivery: options.delivery, check: { proveWindowOver: async input => {
      asked.push(input);
      options.duringWindow?.(w);
      return typeof proof === 'function' ? proof() : proof && typeof proof === 'object' ? { ...identity, ...proof } : proof;
    } } });
    w.signedTransaction = signedTransfer(w.wallet, PLANNED, { content: { ...w.request.transaction.content, reference_block: 100 } });
    const identity = { operationId: ID, wallet: w.wallet.address, nonce: PLANNED, storageAddress: ADDRESS, hash: w.signedTransaction.hash };
    if (options.spent) w.include();
    options.setup?.(w);
    const ended = await w.start().retireFetched(ID);
    return { w, asked, ended, given: w.saved.proofs.filter(Boolean) };
  };
  await t.test('the whole proof reaches the delivery, which decides', async () => {
    const { w, asked, ended, given } = await tryWith(whole);
    assert.deepEqual([asked.length, asked[0].request, asked[0].wallet], [1, w.request, w.wallet.address]);
    const { hash } = w.signedTransaction;
    assert.deepEqual([asked[0].operationId, asked[0].hash, asked[0].referenceBlock], [ID, hash, 100]);
    assert.deepEqual(given, [{ window: { ...whole, operationId: ID, wallet: w.wallet.address, nonce: PLANNED, storageAddress: ADDRESS, hash } }]);
    // This delivery takes only the proof of a used account number, so nothing is freed.
    assert.deepEqual([ended, w.saved.ends], [false, 0]);
  });
  await t.test('it is not read once the account number was used', async () => {
    const { asked, ended } = await tryWith(whole, { spent: true });
    assert.deepEqual([asked.length, ended], [0, true]);
  });
  await t.test('an open permission stays held even after the whole window', async () => {
    const { w, asked, ended, given } = await tryWith(whole, { leased: true, setup: w => { w.at += 365 * 86_400_000; } });
    assert.deepEqual([asked.length, ended, given, w.saved.ends], [0, false, [], 0]);
  });
  await t.test('a request that can still get permission stays held', async () => {
    const { w, asked, ended, given } = await tryWith(whole, { delivery: { neverLeased: () => false } });
    assert.deepEqual([asked.length, ended, given, w.saved.ends], [0, false, [], 0]);
  });
  await t.test('a request read under a lease still needs a spent number when the permission ends during the read', async () => {
    let closed = false;
    const { w, asked, ended, given } = await tryWith(whole, { leased: true, delivery: { neverLeased: () => closed },
      setup: w => { w.answers.findTransferAtNonce = answer => { closed = true; return answer; }; } });
    assert.deepEqual([closed, asked.length, ended, given, w.saved.ends], [true, 0, false, [], 0]);
  });
  await t.test('permission stays closed through the window check', async () => {
    let closed = true;
    const { w, asked, ended, given } = await tryWith(whole, { delivery: { neverLeased: () => closed }, duringWindow: () => { closed = false; } });
    assert.deepEqual([asked.length, ended, given, w.saved.ends], [1, false, [], 0]);
  });
  const uncertain = {
    'a stop during the nonce read': w => { w.answers.findTransferAtNonce = result => { w.stop = true; return result; }; },
    'no chain identity': w => { delete w.pins.chainIdentity; delete w.request.transaction.content.chainIdentity; delete w.signedTransaction.content.chainIdentity; },
    'an empty chain identity': w => { w.pins.chainIdentity = w.request.transaction.content.chainIdentity = w.signedTransaction.content.chainIdentity = ''; },
    'a numeric chain identity': w => { w.pins.chainIdentity = w.request.transaction.content.chainIdentity = w.signedTransaction.content.chainIdentity = 1; },
    'a missing transfer with a hash': w => { w.answers.findTransferAtNonce = () => ({ status: 'not-found', hash: 'ab'.repeat(32) }); },
    'another purchase in the delivery': w => { w.answers.findTransferAtNonce = result => { w.row.operation_id = 'other'; return result; }; },
    'another wallet in the delivery': w => { w.row.wallet = 'other'; },
    'another sender on the request': w => { w.request.transaction.content.from = 'other'; },
    'another signing address on the request': w => { w.request.transaction.content.from_ed25519_address = 'other'; },
    'another signed sender': w => { w.signedTransaction.content.from = 'other'; },
    'another signed chain': w => { w.signedTransaction.content.chainIdentity = 'other'; },
    'another signed network': w => { w.signedTransaction.content.network = 'other'; },
    'another signed type': w => { w.signedTransaction.content.type = 'native'; },
    'another signed destination': w => { w.signedTransaction.content.to = 'other'; },
    'other signed data': w => { w.signedTransaction.content.data = []; },
    'a malformed signed hash': w => { w.signedTransaction.hash = 'g'.repeat(64); },
    'no saved signed order': w => { w.signedTransaction = null; },
    'no signed reference block': w => { delete w.signedTransaction.content.reference_block; },
    'another signed account number': w => { w.signedTransaction.content.nonce += 1; },
    'another signing address': w => { w.signedTransaction.content.from_ed25519_address = '0x' + 'ab'.repeat(32); },
    'no storage address': w => { delete w.request.transaction.content.to; delete w.signedTransaction.content.to; },
    'no network pin or request network': w => { delete w.pins.network; delete w.request.network; },
    'a different block in the request': w => { w.request.transaction.content.reference_block = 99; },
    'a source on another network': w => { w.pins.network = 'TEST-other'; },
    'a source on another chain': w => { w.pins.chainIdentity = 'cd'.repeat(32); },
    'an unknown account number': w => { w.answers.findTransferAtNonce = () => ({ status: 'unknown' }); },
    'an unreadable history': w => { w.answers.findTransferAtNonce = () => { throw new Error('TEST'); }; },
    'the order itself used the number': w => w.include(signedTransfer(w.wallet, PLANNED, { content: w.request.transaction.content })),
    'the transaction cannot be read': w => { w.include(); w.answers.getTxByHash = () => { throw new Error('TEST'); }; },
  };
  for (const [name, setup] of Object.entries(uncertain)) await t.test(name, async () => {
    const { w, asked, ended, given } = await tryWith(whole, { setup });
    assert.deepEqual([asked.length, ended, given, w.saved.ends, w.closed], [0, false, [], 0, 1]);
  });
  const parts = {
    'another purchase': { operationId: 'pur_other' }, 'another wallet': { wallet: '0x' + 'ab'.repeat(32) }, 'another account number': { nonce: PLANNED + 1 },
    'another address': { storageAddress: 'stor-' + '2'.repeat(40) }, 'another signed hash': { hash: 'ab'.repeat(32) }, 'no signed hash': { hash: undefined },
    'another reference block': { referenceBlock: 99, readFrom: 99 }, 'a negative reference block': { referenceBlock: -1, readFrom: -1 }, 'a negative start': { readFrom: -1 },
    'the margin takes the end outside safe integers': { windowBlocks: Number.MAX_SAFE_INTEGER - 100, marginBlocks: 1, closingBlock: { number: Number.MAX_SAFE_INTEGER, checked: true }, readThrough: Number.MAX_SAFE_INTEGER },
    'nothing': null, 'a word alone': true, 'another network': { network: 'TEST-other' }, 'another chain': { chainIdentity: 'cd'.repeat(32) }, 'no reference block': { referenceBlock: undefined }, 'no window': { windowBlocks: undefined },
    'an empty window': { windowBlocks: 0 }, 'no safety margin': { marginBlocks: 0 }, 'a chain short of the margin': { closingBlock: { number: 159, checked: true } },
    'a closing block that was not checked': { closingBlock: { number: 160 } }, 'no closing block': { closingBlock: undefined }, 'a read that starts late': { readFrom: 101 },
    'a read that ends early': { readThrough: 159 }, 'a gap': { gaps: 1 }, 'gaps that nobody counted': { gaps: undefined }, 'a window that holds the order': { holdsOrder: true },
    'a window that nobody searched': { holdsOrder: undefined }, 'a block written as text': { referenceBlock: '100' },
  };
  for (const [name, change] of Object.entries(parts)) await t.test(name, async () => {
    const { asked, ended, given, w } = await tryWith(change && typeof change === 'object' ? { ...whole, ...change } : change);
    assert.deepEqual([asked.length, ended, given, w.saved.ends], [1, false, [], 0]);
  });
  await t.test('a read that fails', async () => {
    const { ended, given } = await tryWith(() => { throw new Error('TEST the node read fails'); });
    assert.deepEqual([ended, given], [false, []]);
  });
});
