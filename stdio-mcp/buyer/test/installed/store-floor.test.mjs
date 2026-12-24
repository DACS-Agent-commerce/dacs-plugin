import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {register} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MessageChannel, receiveMessageOnPort} from 'node:worker_threads';

// Tells this process every module that is asked for. It replaces none.
const {port1, port2} = new MessageChannel();
register('data:text/javascript,' + encodeURIComponent(`
  let port;
  export function initialize(given) { port = given; }
  export function resolve(specifier, context, next) { port.postMessage(specifier); return next(specifier, context); }`),
{parentURL: import.meta.url, data: port2, transferList: [port2]});
const asked = () => {
  const names = [];
  for (let next; (next = receiveMessageOnPort(port1)); ) names.push(next.message);
  return names;
};

test('Node 20 loads the purchase store and refuses to open one before any path, file or database', async t => {
  assert.equal(process.versions.node, '20.19.0');
  const dir = mkdtempSync(join(tmpdir(), 'store-floor-')), keystoreRealPath = join(dir, 'wallet');
  t.after(() => { port1.close(); rmSync(dir, {recursive: true, force: true}); });
  let calls = 0;
  const unexpected = () => { calls++; throw Error('unexpected call'); };
  const journal = Object.fromEntries(['withLock', 'update', 'liveView', 'approvalView', 'archivedApproval', 'isLive', 'isInOwnerCallback'].map(name => [name, unexpected]));

  const {openPurchaseStore} = await import('../../src/purchase-store.mjs');
  const refused = {code: 'runtime_unsupported', message: 'runtime_unsupported'};
  await assert.rejects(openPurchaseStore({owner: Object.freeze({}), journal, keystoreRealPath, clock: {now: unexpected}}), refused);
  await assert.rejects(openPurchaseStore({owner: null, journal: null, keystoreRealPath: 'not/absolute', clock: null}), refused);
  await assert.rejects(openPurchaseStore(), refused);

  const names = asked();
  for (const name of ['../../src/purchase-store.mjs', './journal.mjs', '@kynesyslabs/dacs-client']) assert.ok(names.includes(name), name);
  assert.deepEqual(names.filter(name => /sqlite$/.test(name)), []);
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(dir), []);
  for (const suffix of ['.purchases.sqlite', '.purchases.json']) assert.equal(existsSync(keystoreRealPath + suffix), false);

  // The saved view of a purchase refuses the same way, for a valid ID and before it looks at the ID, the keystore or a file.
  const {assertPurchaseRuntime, openSavedPurchases} = await import('../../src/purchase-store.mjs'), {createColdStatus} = await import('../../src/cold-status.mjs');
  assert.throws(assertPurchaseRuntime, refused);
  const status = createColdStatus({get keystorePath() { return unexpected(); }, get chainRpcUrl() { return unexpected(); }}, unexpected);
  for (const id of [`pur_${'0'.repeat(16)}`, 'not an ID']) await assert.rejects(status(id), refused);
  await assert.rejects(openSavedPurchases({journal: {read: unexpected}, keystoreRealPath}), refused);
  await assert.rejects(openSavedPurchases(), refused);
  const later = asked();
  assert.ok(later.includes('../../src/cold-status.mjs'));
  assert.deepEqual([later.filter(name => /sqlite$/.test(name)), calls, readdirSync(dir)], [[], 0, []]);
});
