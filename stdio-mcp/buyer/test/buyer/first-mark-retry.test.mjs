// The first temporary mark survives a failed directory sync or link. Only the exact mark of that claim can be discarded.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { fstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { withState } from '../helpers/claim-mark-child.mjs';
import { BOTH, NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';
import { assertBuysNext, documentOf, newHome, REAL, RECORD } from '../helpers/unsent-anchor.mjs';

const { withClaimMark } = await import('../../src/claim-mark.mjs');
const sealed = saved => {
  const data = { ...saved };
  delete data.checksum;
  return JSON.stringify({ ...data, checksum: createHash('sha256').update(JSON.stringify(data)).digest('hex') });
};

for (const [name, retry = ''] of [['fsyncSync'], ['linkSync'], ['linkSync', ' before link'], ['linkSync', ' after link'], ['linkSync', ' after link at an earlier revision']])
test(`a first mark interrupted at ${name} can finish after the normal unsent ending${retry && ' and another stop' + retry}`, async t => {
  const home = newHome(t), state = join(home, 'state'), world = await createStartWorld(t, { ...withState(home), ...REAL });
  const pending = () => readdirSync(state).find(file => file.endsWith('.step.tmp'));
  const original = fs[name];
  let interrupted;
  const fault = t.mock.method(fs, name, (...args) => {
    if (!interrupted && (name === 'linkSync' ? String(args[0]).endsWith('.step.tmp') : fstatSync(args[0]).isDirectory()) && pending()) {
      interrupted = join(state, pending());
      throw Object.assign(new Error('one write failed'), { code: 'EIO' });
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try { await world.buy(); } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(interrupted);
  const { id } = world.newest(), slot = documentOf(home).useIntents[id][RECORD];
  assert.deepEqual([slot.writeState, slot.closed, slot.unsigned?.neverClaimed, sentOf(world.effects())], ['unsent', true, true, NOTHING]);
  const step = JSON.parse(readFileSync(interrupted.slice(0, -4))), text = readFileSync(interrupted, 'utf8'), mark = JSON.parse(text);
  assert.deepEqual([mark.purchaseId, mark.revision, mark.originalRequestHash], [id, step.revision + 1, slot.originalRequestHash]);
  const journal = withClaimMark(world.journal, state, world.address);
  const revision = documentOf(home).revision;
  assert.ok(revision > mark.revision);
  for (const bad of [text + ' ', sealed({ ...mark, revision: step.revision }), sealed({ ...mark, revision: revision + 1 }),
    sealed({ ...mark, revision, walletJournalId: 'another' }), sealed({ ...mark, bindingHash: 'f'.repeat(64) })]) {
    writeFileSync(interrupted, bad);
    await assert.rejects(journal.withLock(assert.fail), { code: 'purchase_files_older' });
    assert.equal(readFileSync(interrupted, 'utf8'), bad);
  }
  writeFileSync(interrupted, text);
  const file = interrupted.slice(0, -4);
  writeFileSync(file, sealed({ ...step, walletJournalId: 'another' }));
  await assert.rejects(journal.withLock(assert.fail), { code: 'purchase_files_older' });
  assert.equal(readFileSync(interrupted, 'utf8'), text);
  writeFileSync(file, sealed(step));
  if (retry) {
    let path;
    const again = t.mock.method(fs, 'linkSync', (from, to) => {
      if (from !== interrupted) return original(from, to);
      path = to;
      if (retry.startsWith(' after link')) original(from, to);
      throw Object.assign(new Error('interrupted retry'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    try { await assert.rejects(journal.withLock(assert.fail), { code: 'purchase_claim_mark_failed' }); }
    finally { again.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(path);
    assert.equal(readFileSync(interrupted, 'utf8'), sealed({ ...mark, revision }));
    assert.equal(fs.existsSync(path), retry.startsWith(' after link'));
    if (retry.startsWith(' after link')) {
      assert.equal(fs.statSync(interrupted).ino, fs.statSync(path).ino);
      if (retry.endsWith('earlier revision')) writeFileSync(interrupted, text);
    }
  }
  await journal.withLock(() => {});
  assert.equal(readdirSync(state).some(file => file.includes('.step')), false);
  assert.equal(await journal.claimMark.check(), sealed({ ...mark, revision }));
  assert.deepEqual([(await world.saved(id)).held, sentOf(world.effects())], [BOTH, NOTHING]);
  await assertBuysNext(world, id);
});
