// The lane reader a buyer session's protocol asks before it frees a wallet: the server's one reader of its signed relay, with
// the client's word for a payment translated. Any other question and any failure throws, and the client then frees nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientLaneReader } from '../src/sdk/switch-on.mjs';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

test("the client's question about a native payment is asked as pay, and every other kind throws", async () => {
  const asked = [], pending = Promise.resolve('unsigned');
  let answer = 'unsigned';
  const read = clientLaneReader((question) => { asked.push(question); return answer; });
  assert.equal(read({ operationId: 'purchase', kind: 'native' }), 'unsigned');
  assert.deepEqual(asked, [{ operationId: 'purchase', kind: 'pay' }], 'the reader is asked once, about the payment');
  for (const kind of ['pay', 'create', '', undefined, null, 'Native']) {
    assert.throws(() => read({ operationId: 'purchase', kind }), { name: 'TypeError', message: 'signed_lane_kind_unknown' }, String(kind));
  }
  assert.equal(asked.length, 1, 'no other kind reaches the reader');
  for (answer of ['signed', true, false, null, undefined, '', pending]) assert.equal(read({ operationId: 'purchase', kind: 'native' }), answer, 'the answer is returned as it is');

  const unreadable = new Error('the store cannot be read');
  assert.throws(() => clientLaneReader(() => { throw unreadable; })({ operationId: 'purchase', kind: 'native' }), (error) => error === unreadable);
  for (const none of [null, undefined]) {
    assert.equal(typeof clientLaneReader(none), 'function');
    assert.throws(() => clientLaneReader(none)({ operationId: 'purchase', kind: 'native' }), TypeError);
  }
});

// With purchases on, the switch builds it; with purchases off, the app builds it for the passive evidence ports.
test('the server builds one lane reader', () => {
  const files = readdirSync(SRC, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'));
  const built = files.flatMap((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [...readFileSync(path, 'utf8').matchAll(/\bcreateSignedLaneReader\b/g)].map(() => relative(SRC, path));
  }).sort();
  assert.deepEqual(built, ['app.mjs', 'app.mjs', join('sdk', 'switch-on.mjs'), join('sdk', 'switch-on.mjs'), join('wallet', 'signed-relay-admission.mjs')]);
  const grantReaders = files.filter((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8').includes('signed_relay_grants'))
    .map((entry) => relative(SRC, join(entry.parentPath, entry.name))).sort();
  // Journal capacity uses grant existence, confirmed_hash and capability_hash for broadcast lookup.
  // It takes no signed state from the grant: that is for the lane reader, the stored rules and the Agreement delivery.
  // The switch looks for a signature lease of the approved payment only to word the answer of a cancel that ended nothing.
  assert.deepEqual(grantReaders, [join('portal', 'agreement-create-delivery.mjs'), join('sdk', 'switch-on.mjs'), join('store', 'database.mjs'), join('wallet', 'relay-journal-room.mjs'), join('wallet', 'signed-relay-admission.mjs')]);
  assert.doesNotMatch(readFileSync(join(SRC, 'wallet', 'relay-journal-room.mjs'), 'utf8'), /lane_stage/);
});
