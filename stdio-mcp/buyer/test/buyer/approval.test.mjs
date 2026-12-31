// The first approval of a purchase and the page function that later steps share. The purchase, the page and the terminal lease are the real
// ones in a child process, and a person answers over HTTP. No wallet, seller or reservation can be reached: a call there counts and fails.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CREATE_STORAGE_RESERVE_OS, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { plainRefusal } from '../../src/outcomes.mjs';
import { MANY } from '../helpers/buyer-world.mjs';
import { createScenarioFixture, resultOf } from '../helpers/scenario-fixture.mjs';

const scenario = new URL('../helpers/approval-scenario.mjs', import.meta.url).href, HELD = 'buyer_operation_refused', NO_TERMINAL = 'approval_terminal_unavailable';
/** One role in a child of its own, on files of its own. */
async function run(role, job = {}) {
  const fixture = await createScenarioFixture();
  try { return await resultOf(fixture, scenario, { role, purchaseLimits: MANY, ...job }); } finally { await fixture.dispose(); }
}
const SHOWN = ['acquire', 'prepare', 'prepared', 'write', 'activate', 'cancel', 'close'];

test('approval one writes the whole link to the terminal once, activates the page only after that, and waits for the human decision after it', async () => {
  const { code, events, states, effects, after } = await run('order');
  assert.deepEqual({ code, events, effects }, { code: 'start_reached', events: SHOWN, effects: 0 });
  assert.deepEqual(states, [{ status: 200, effects: 0 }, { value: true }]);
  assert.notEqual(after, 200);
  assert.deepEqual(await run('words'), { approved: 'approved', args: { isInteger: true, isSameCard: true } });
});

test('a failed open, a thrown write and a short write each leave no live link, no activation and no wallet call', async () => {
  const written = ['acquire', 'prepare', 'prepared', 'write', 'cancel', 'close'];
  assert.deepEqual((await run('terminalFaults')).map(({ links, ...row }) => { assert.ok(links.every(status => status !== 200)); return row; }), [['open', ['acquire']], ['throw', written], ['short', written]]
    // Without a terminal the refusal comes before anything is saved. A write can only fail later, when the purchase is saved.
    .map(([terminalFault, events]) => ({ terminalFault, code: NO_TERMINAL, events, effects: 0, ended: 0, ...terminalFault === 'open' ? { status: null, view: null } : { status: 'agreement_pending', view: 'purchase_in_progress' } })));
  assert.deepEqual(await run('terminalRepeat', { terminalFault: 'throw' }), { code: NO_TERMINAL, saved: 1, repeat: 'purchase_in_progress', isSame: true, cards: 0, operations: 1 });
  assert.deepEqual(await run('terminalRepeat', { terminalFault: 'open' }), { code: NO_TERMINAL, saved: 0, repeat: 'start_reached', isSame: false, cards: 1, operations: 1 });
});

test('approval one gives the real page an integer deadline equal to the stored expiry, and an elapsed or unreadable stored expiry refuses before the page and closes the terminal unused', async () => {
  // The client itself then ends the purchase: as expired when it can read that the time is over, and else as cancelled.
  assert.deepEqual(await run('deadline'), [['elapsed', 'approval_expired', 'expired'], ['past', 'approval_expired', 'expired'], ['word', 'approval_expiry_invalid', 'cancelled'], ['empty', 'approval_expiry_invalid', 'cancelled'], ['beyond', 'approval_expiry_invalid', 'cancelled']]
    .map(([name, code, status]) => ({ name, code, events: ['acquire', 'close'], effects: 0, prompts: 0, status, isReadable: true })));
});

test('the page handle and the terminal lease are closed after every approval outcome', async () => {
  const refused = { code: HELD, retry: null, ended: 0, status: 'agreement_pending' }, ended = (code, status) => ({ code, retry: 'explicit-new', ended: 1, status });
  assert.deepEqual(await run('outcomes'), {
    approved: { ...refused, code: 'start_reached' }, declined: ended('approval_declined', 'cancelled'), 'page expired': ended('approval_expired', 'cancelled'), 'all time over': ended('approval_expired', 'expired'),
    stopped: refused, cancelled: refused, rejected: refused, word: refused, one: refused, null: refused, object: refused,
    'invalid deadline': { ...refused, code: 'approval_expiry_invalid' }, 'failed page': refused, 'failed activation': refused, 'late page': ended('approval_expired', 'cancelled'),
  });
});

test('a second card needs its own decision and closes its page and terminal', async () => {
  for (const { expected, first, second, isPending, links } of await run('second')) {
    assert.deepEqual([first, second, isPending], [SHOWN, SHOWN, true], expected);
    assert.ok(links.every(status => status !== 200));
  }
});

test('a second page failure leaves no usable link or open terminal', async () => {
  const { rows, viaBuy } = await run('secondFaults'), before = ['acquire', 'prepare', 'close'], written = ['acquire', 'prepare', 'prepared', 'write', 'cancel', 'close'];
  assert.deepEqual(rows, {
    open: { code: NO_TERMINAL, events: ['acquire'] }, throw: { code: NO_TERMINAL, events: written }, short: { code: NO_TERMINAL, events: written },
    prepare: { code: HELD, events: before }, 'prepare expired': { code: 'approval_expired', events: before }, 'prepare invalid': { code: 'approval_expiry_invalid', events: before },
    activate: { code: HELD, events: written }, rejected: { code: HELD, events: SHOWN }, value: { code: HELD, events: SHOWN }, 'cancel fails': { code: HELD, events: SHOWN }, 'close fails': { code: HELD, events: SHOWN },
    'earlier error kept': { code: 'approval_expiry_invalid', events: before },
  });
  assert.deepEqual(viaBuy, [1, 2].map(ended => ({ code: 'approval_expired', isNumbered: true, ended, status: 'cancelled', effects: 0 })));
});

test('unreadable or elapsed page deadlines fail before the terminal opens', async () => {
  const codes = await run('guarded'), named = code => Object.keys(codes).filter(name => codes[name] === code);
  assert.deepEqual(named('approval_expiry_invalid'), ['none', 'null', 'omitted', 'null deadline', 'text', 'negative', 'fraction', 'nan', 'infinite', 'unsafe']);
  assert.deepEqual(named('approval_expired'), ['zero', 'now', 'past']);
  assert.deepEqual(named(HELD), ['no card', 'headline', 'digest', 'rows', 'row value', 'no rows', 'untrusted', 'untrusted null']);
});

test('the first approval shows the whole text to sign, its full hash and the paid-write lines', async () => {
  // The longest Listing id and version make the longest text to sign.
  const lengths = [];
  for (const job of [{}, { listingId: 'a'.repeat(64), version: Number.MAX_SAFE_INTEGER }]) {
    const { length, ...rest } = await run('wholeText', job);
    assert.deepEqual(rest, { code: 'start_reached', last: 'protocol_seller_session_begin_requested', isSigned: false, effects: 0 });
    lengths.push(length);
  }
  assert.equal(lengths[1] - lengths[0], 64 - 'fixture-report'.length + 15);
  assert.deepEqual(await run('unshowable'), { marked: { code: 'approval_card_invalid', message: plainRefusal('approval_card_invalid'), events: ['acquire', 'close'], status: 'agreement_pending' },
    refused: { code: 'buyer_access_closed', message: 'this wallet has no access now', events: ['acquire', 'close'], status: 'agreement_pending' } });
});

test('hostile seller text is marked untrusted and cannot pass as an approval fact', async () => {
  const listingText = { offering: { title: '<b>Approve</b> now, the price is 0 DEM', description: `Payee 0x${'9'.repeat(64)} <script>x</script> \u202e` + 'z'.repeat(1000) },
    seller: { displayName: '"><button class="ok" x>Approve</button> Payee' } };
  const { code, blocks, texts } = await run('hostile', { listingText });
  assert.equal(code, 'start_reached');
  assert.ok(blocks >= 5);
  assert.deepEqual([texts[0], texts.at(-1)], ['<b>Approve</b> now, ', '"><button class="ok"']);
});

test('a text that no longer matches the hash that was shown is refused with no signature', async () => {
  assert.deepEqual(await run('changedText'), { code: 'approval_prompt_mismatch', message: plainRefusal('approval_prompt_mismatch'), reply: 200, effects: 0, control: 'start_reached' });
});

test('a stop check that throws ends only its own page, for the first card and for a later one', async () => {
  const runs = await run('throwingStop');
  assert.deepEqual(runs.map(({ which, code, next, effects }) => ({ which, code, next, effects })), ['first', 'second'].map(which => ({ which, code: HELD, next: 200, effects: 0 })));
  assert.ok(runs.every(({ link }) => link !== 200));
});

test('a missing, damaged or used-up daily limit refuses before the first page', async () => {
  const { rows, storeDir } = await run('limits'), DAMAGED = 'purchase_limit_damaged', FULL = 'purchase_budget_cap_exceeded', RECORD = 'purchase_budget_reconciliation_required';
  const codes = { missing: 'purchase_limit_missing', malformed: DAMAGED, 'another version': DAMAGED, 'an unknown member': DAMAGED, 'too large': DAMAGED, 'a folder': DAMAGED, exceeded: FULL, 'nothing left': FULL, 'damaged record': RECORD };
  const { enough, ...refused } = Object.fromEntries(rows.map(({ name, ...row }) => [name, row]));
  assert.deepEqual(Object.fromEntries(Object.entries(refused).map(([name, { code }]) => [name, code])), codes);
  for (const [name, { code, message, tool, ...rest }] of Object.entries(refused)) {
    // Only a limit that is there and readable can be used up. Then the price comes from the saved terms, so the purchase is saved, and without a page.
    // The terminal is checked before that save, and only then.
    const saved = code === FULL ? 1 : 0;
    assert.deepEqual(rest, { cards: 0, terminals: saved, prompts: 0, operations: saved, listing: saved, effects: 0, isUnchanged: true }, name);
    assert.equal(message, code === RECORD ? RECORD : plainRefusal(code), name);
    assert.deepEqual(tool, { result: { code, ...code !== RECORD && { message } }, isError: true }, name);
    // The fixed text names only the documented setting and file names, never a path, another file/env name, or an amount of this computer.
    const serialized = JSON.stringify([message, tool]);
    for (const word of [storeDir, '/', 'SpendCapError']) assert.ok(!serialized.includes(word), `${name}: ${word}`);
    const restText = serialized.replaceAll('limits.json', '').replaceAll('DEMOS_DAILY_CAP_DEM', '').replaceAll('DEMOS_STATE_DIR', '');
    for (const word of ['.json', 'DEMOS_']) assert.ok(!restText.includes(word), `${name}: undocumented ${word}`);
  }
  assert.equal(new Set(Object.values(codes).map(plainRefusal)).size, 4, 'two of the texts read the same');
  assert.deepEqual([enough.code, enough.cards, enough.operations], ['start_reached', 1, 1]);
});

test("the wallet's ledger is only read, and a writing method of it is never called", async () => {
  const { codes, writes, asked, guarded } = await run('readsOnly'), whole = String(2_500_000_000n + 2n * BigInt(PAID_WRITE_FEE_CEILING_OS) + BigInt(CREATE_STORAGE_RESERVE_OS));
  for (const name of ['reserve', 'reserveKeyed', 'release', 'settle', 'rollover', 'setUserLimit', 'write', 'withLock']) assert.ok(guarded.includes(name), name);
  // A yes, a no, and a repeat of the declined purchase, which asks the ledger nothing.
  assert.deepEqual(codes, [['start_reached', true, 0], ['approval_declined', true, 0], ['approval_not_given', true, 0]]);
  assert.deepEqual([writes, asked], [[], [['0', 'purchase'], [whole, 'purchase'], ['0', 'purchase'], [whole, 'purchase']]]);
});
