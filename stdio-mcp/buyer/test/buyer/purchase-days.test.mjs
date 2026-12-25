// How many days of forty purchases the approval record takes, with a restart between the days. The first test measures real purchases
// through the installed client. The second runs the days through the shipped journal, ledger, lane and approval guard with records of that size.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openOf } from '../helpers/open-approvals.mjs';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { DAY, filesOf, finish, idOf, openWorld, START } = await import('./approval-archive-child.mjs');
const { largestRest, MAX_APPROVAL_SECTION_BYTES } = await import('../../src/approval-records.mjs'), { PURCHASE_JOURNAL_MAX_BYTES, purchaseRoom } = await import('../../src/journal.mjs');
const { approvalRecordHasRoom } = await import('../../src/purchase-gates.mjs');
/** What the closed approvals of one purchase take in the journal, at most. The first test holds this to real purchases. */
const CLOSED = 6_300;
const A_DAY = 40, bytes = value => Buffer.byteLength(JSON.stringify(value)), readJson = file => JSON.parse(readFileSync(file, 'utf8'));
/** The bytes that one purchase takes in the approval section of a journal. */
const sizeIn = ({ approvals, useIntents }, id) => bytes({ [id]: approvals[id] }) + bytes({ [id]: useIntents[id] });

/** The size of the approval records of one real purchase before and after its end, for each way it can end. */
async function measure(t) {
  const template = await createAnchoredTemplate(t), sizes = {};
  for (const [name, status, answer] of [
    ['paid', 'settled_verified', () => 'approve'],
    ['declined', 'cancelled', page => page.kind === 'payment' ? 'deny' : 'approve'],
    ['expired', 'expired', (page, world) => { if (page.kind !== 'pay-approval') return 'approve'; world.advance(DAY); return 'leave'; }],
    ['cancelled', 'cancelled', page => page.kind === 'pay-approval' ? 'deny' : 'approve'],
  ]) {
    const { world, anchored: { id }, anchored } = await openFromTemplate(t, template, { answer });
    let open = 0;
    const note = run => { open = Math.max(open, sizeIn(readJson(world.journalFile), id)); return run(); };
    for (const label of ['guard.closeBinding', 'readJournal.updateApprovals']) world.on(label, note);
    assert.equal((await world.pay(anchored)).code, null, name);
    assert.equal(world.readers.operation(id).status, status, name);
    const saved = readJson(world.journalFile);
    assert.deepEqual(openOf(saved.approvals[id]), [], `no approval of a purchase that is ${name} stays open`);
    sizes[name] = { open, closed: sizeIn(saved, id) };
    await world.close();
  }
  return sizes;
}

test('a paid, a declined, an expired and a cancelled purchase leave only closed approvals, of a known size', async t => {
  const sizes = await measure(t), closed = Math.max(...Object.values(sizes).map(each => each.closed));
  t.diagnostic(JSON.stringify(sizes));
  assert.ok(sizes.paid.open > sizes.paid.closed, `${sizes.paid.open} bytes open, ${sizes.paid.closed} bytes closed`);
  assert.ok(sizes.declined.open > sizes.declined.closed, `${sizes.declined.open} bytes open, ${sizes.declined.closed} bytes closed`);
  assert.ok(closed <= CLOSED && closed > CLOSED - 100, `${closed} bytes for the largest closed purchase`);
});

test('forty purchases a day fit for as many days as the record allows, and go on fitting when closed records move to the archive', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-days-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Records that take at least as much as the largest real one. The first purchase shows how much is missing.
  const files = filesOf(dir), section = () => { const { approvals, useIntents } = readJson(files.journal); return { approvals, useIntents }; };
  let world = await openWorld(dir), number = 0;
  const buy = async padding => { await world.journal.withLock(owner => finish(world, owner, idOf(++number), { padding })); return sizeIn(section(), idOf(number)); };
  const bare = await buy(0), padding = Math.max(0, CLOSED - bare), size = await buy(padding);
  assert.ok(size >= CLOSED, `${size} bytes for each purchase`);

  // Without the move, this is how many whole days fit before the record refuses a new purchase.
  const snapshot = await world.journal.read(), sample = idOf(number), hasRoom = count => {
    const ids = Array.from({ length: count }, (_, n) => idOf(500_000 + n));
    const filled = kind => Object.fromEntries(ids.map(id => [id, JSON.parse(JSON.stringify(snapshot[kind][sample]).replaceAll(sample, id))]));
    return purchaseRoom({ ...snapshot, approvals: filled('approvals'), useIntents: filled('useIntents') }, idOf(9999)).room;
  };
  let days = 0;
  const kept = largestRest({ ...snapshot, approvals: {}, useIntents: {} }, idOf(9999)).section;
  // The last purchase of a day needs its room too, with the others of that day already closed.
  while (hasRoom((days + 1) * A_DAY - 1)) days++;
  t.diagnostic(JSON.stringify({ size, kept, days }));
  // A new purchase needs room for its largest possible records, which is more than half of the section. The rest holds the closed ones.
  assert.equal(days, Math.floor(((MAX_APPROVAL_SECTION_BYTES - kept) / size + 1) / A_DAY));
  assert.equal(days, 1, 'full days without the move');

  // One day more than that, with the files opened again each day. Whatever is closed and over moves when room is needed, so every purchase finds room.
  number = 0;
  rmSync(dir, { recursive: true, force: true });
  const again = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-days-'))), stored = filesOf(again);
  t.after(() => rmSync(again, { recursive: true, force: true }));
  let operations = new Map(), largest = 0;
  for (let day = 0; day <= days; day++) {
    world = await openWorld(again, { now: START + day * DAY });
    for (const [id, operation] of operations) world.operations.set(id, operation);
    for (let n = 0; n < A_DAY; n++) {
      assert.equal(approvalRecordHasRoom(await world.journal.read()), true, `day ${day + 1}, purchase ${n + 1}`);
      await world.journal.withLock(owner => finish(world, owner, idOf(++number), { padding }));
      const { approvals, useIntents } = readJson(stored.journal);
      largest = Math.max(largest, bytes({ approvals, useIntents }));
    }
    ({ operations } = world);
  }
  const { approvals } = readJson(stored.journal), { moved } = readJson(stored.archive), live = Object.keys(approvals), archived = Object.keys(moved);
  t.diagnostic(JSON.stringify({ purchases: number, live: live.length, archived: archived.length, largest, archiveBytes: readFileSync(stored.archive).length }));
  assert.equal(number, (days + 1) * A_DAY);
  assert.equal(hasRoom(number - 1), false, 'the same purchases do not fit without the move');
  assert.ok(largest < MAX_APPROVAL_SECTION_BYTES, `${largest} live bytes`);
  assert.ok(readFileSync(stored.journal).length < PURCHASE_JOURNAL_MAX_BYTES);
  assert.ok(archived.length > 0);
  assert.deepEqual([...live, ...archived].sort(), Array.from({ length: number }, (_, n) => idOf(n + 1)), 'each purchase is in one of the two files, and in one only');
});
