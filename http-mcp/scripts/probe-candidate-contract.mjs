// Run from the HTTP package against one verified offline installation.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../public/portal/tp1-identity-record.mjs';
import { SWITCHES } from '../src/config.mjs';

const root = resolve(process.argv[2]);
// Resolve import-only exports with the offline installation as the parent.
const entries = new Map();
const read = file => readFileSync(file, 'utf8');
function candidate(name) {
  if (!entries.has(name)) {
    const source = `try { console.log(import.meta.resolve(process.argv[1])); }
      catch (error) { if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error; }`;
    const url = execFileSync(process.execPath, ['--input-type=module', '-e', source, name], { cwd: root, encoding: 'utf8' }).trim();
    entries.set(name, url);
  }
  return entries.get(name) ? import(entries.get(name)) : Promise.resolve({});
}
const lock = JSON.parse(read(join(root, 'package-lock.json')));
const version = lock.packages['node_modules/@kynesyslabs/dacs-client'].version;
const report = { version };
const functions = object => Object.keys(object).filter(name => typeof object[name] === 'function').sort();
const client = await candidate('@kynesyslabs/dacs-client');
const core = await candidate('@kynesyslabs/dacs');
const wire = await candidate('@kynesyslabs/dacs/wire');
const identity = wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const admission = { binding: {}, currentLocal: () => ({}) };
const db = new DatabaseSync(':memory:');
const endpoint = 'https://node.example.invalid/';
const stopped = () => false;
const options = { admission, db, stopped, config: {}, ops: {}, coordinates: {}, purposes: { APPROVE_PURCHASE: 'test' } };

async function check(name, run) {
  try { report[name] = await run(); }
  catch (error) { report[name] = { error: error.code ?? error.message }; }
}

async function inventory() {
  const names = new Map();
  for (const dir of ['src', 'bin', 'public']) {
    for (const path of readdirSync(dir, { recursive: true }).filter(file => file.endsWith('.mjs'))) {
      const imports = /(?:import|export)\s*\{([^{}]+)\}\s*from\s*['"](@kynesyslabs\/dacs(?:-client)?[^'"]*)['"]/g;
      for (const [, list, entry] of read(join(dir, path)).matchAll(imports)) {
        const members = names.get(entry) ?? new Set();
        for (const field of list.split(',')) if (field.trim()) members.add(field.trim().split(/\s/)[0]);
        names.set(entry, members);
      }
    }
  }
  names.set('@kynesyslabs/dacs-client/purchase/wallet-bridge', ['createPurchaseWalletBridge']);
  names.set('@kynesyslabs/dacs-client/purchase/evidence-recorder', ['createPurchaseEvidenceRecorder']);
  const present = [], absent = [];
  for (const [entry, fields] of names) {
    const module = await candidate(entry);
    for (const field of fields) (module[field] === undefined ? absent : present).push(entry + '#' + field);
  }
  return { present: present.sort(), absent: absent.sort() };
}

await check('imports', inventory);
await check('recorder', async () => {
  const recorder = await candidate('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  if (!recorder.createPurchaseEvidenceRecorder) return 'absent';
  const unused = () => assert.fail('construction accessed the journal');
  const journal = { get: unused, entries: unused, withWalletLock: unused, appendUnderLock: unused };
  return functions(recorder.createPurchaseEvidenceRecorder({ admission, journal }));
});
await check('store', () => {
  const store = client.createSqlitePurchaseStore();
  options.store = store;
  db.exec(client.PURCHASE_STATE_SCHEMA);
  assert.throws(() => store.transaction(db, () => {
    db.exec('CREATE TABLE rollback_probe (value TEXT)');
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='rollback_probe'").get(), undefined);
  const columns = db.prepare("SELECT m.name AS tableName, p.name, p.type FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type='table' ORDER BY m.name,p.cid").all();
  return { methods: functions(store), rollback: true, version: db.prepare('PRAGMA user_version').get().user_version, columns };
});

for (const name of ['createPurchaseService', 'createProtocolPurchases']) {
  await check(name, () => {
    const instance = client[name]({ ...options, passiveOnly: true });
    const members = functions(instance);
    return { passiveOnly: members.includes('prepare') || members.includes('submitAgreement') ? 'absent' : members,
      actionsAdmitted: instance.actionsAdmitted ?? 'absent' };
  });
}
await check('admission', async () => {
  let effects = 0;
  const chain = { getTransactionFees() { effects++; throw new Error('unexpected fee read'); } };
  const make = input => client.createPurchaseService({ ...options, admission: input, chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
  assert.throws(() => make({ binding: {} }), /admission_required/);
  assert.throws(() => client.createProtocolPurchases({ ...options, chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS,
    dacsProtocol: { walletAgreement: { sourceCapability: {} } } }), /source capability/);
  const before = db.prepare('SELECT total_changes() AS count').get();
  const error = await make(admission).prepare({}).catch(reason => reason);
  assert.equal(error.code, 'profile_not_admitted');
  assert.deepEqual(db.prepare('SELECT total_changes() AS count').get(), before);
  assert.equal(effects, 0);
  return { keys: Object.keys(admission), code: error.code, cause: error.cause?.code ?? null, effects };
});

const reads = ['readStorageProgram', 'getAddressBalance', 'getTransactionFees', 'networkIdentity', 'getAddressNonce',
  'observePurchaseTransfer', 'observeTransfer', 'getTransaction', 'findTransferAtNonce'];
function checkReader(reader) {
  assert.equal(reader.pinnedIdentity, identity);
  for (const method of reads) assert.equal(typeof reader[method], 'function', method);
  return { pinnedIdentity: reader.pinnedIdentity, methods: functions(reader) };
}

await check('reader', async () => {
  const { createDemosPublicChainReader } = await candidate('@kynesyslabs/dacs-client/substrate/demos');
  if (!createDemosPublicChainReader) return 'absent';
  const reader = createDemosPublicChainReader({ network: 'testnet', rpcUrl: endpoint, pinnedIdentity: identity,
    fetchImpl: async () => Response.json({ result: 200, response: { number: 0, hash: 'a'.repeat(64) } }) });
  assert.deepEqual(functions(reader), [...reads].sort());
  await assert.rejects(reader.networkIdentity(), { code: 'network_identity_mismatch' });
  return checkReader(reader);
});

await check('transport', async () => {
  const wallet = await candidate('@kynesyslabs/dacs-client/node-wallet');
  const { openDurableWalletJournal } = await candidate('@kynesyslabs/dacs-client/wallet/durable-journal');
  if (!wallet.createNodeTransportOwner) return 'absent';
  const dir = mkdtempSync(join(tmpdir(), 'transport-'));
  const owner = wallet.createNodeTransportOwner({ endpoint, transportAuthority: 'test', fetchImpl: async () => assert.fail('unexpected request') });
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.db'), mode: 'create' });
  let session;
  try {
    const local = owner.currentLocal();
    const binding = await wire.bindTp1Profile({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local,
      readAuthority: async () => ({ local, chainIdentity: identity, provenance: 'test', participants: [], sessionId: null }) });
    session = await wallet.createNodeWalletSession({ owner, journal, admission: { binding, currentLocal: owner.currentLocal }, stopped,
      feeCeilingOs: '1', key: new TextEncoder().encode(Array(11).fill('abandon').concat('about').join(' ')), approve: () => false });
    assert.ok(wallet.isDevnetAgreementTransport(session.transport));
    assert.equal(wallet.isDevnetAgreementTransport({ ...session.transport }), false);
    return checkReader(session.transport.chainReader());
  } finally {
    await session?.close();
    journal.close();
    owner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await check('errors', async () => {
  const cause = new Error('timeout');
  const operation = new client.OperationError('invalid_state', 'test', { status: 'expired' }, { cause });
  const outbound = new client.OutboundError('timeout', 'test', { status: 504, code: 'deadline', cause });
  for (const [file, name] of [['operations', 'OperationError'], ['util/http', 'OutboundError'], ['wallet/demos-signature', 'WalletFormatError']]) {
    const boundary = await import(pathToFileURL(join(root, 'src', file + '.mjs')).href);
    assert.equal(boundary[name], client[name]);
  }
  assert.equal(operation.cause, cause);
  assert.equal(outbound.cause, cause);
  return [operation.code, operation.details.status, outbound.kind, outbound.status, outbound.code];
});
await check('record', () => {
  const bytes = core.canonicalize(wire.TP1_APPROVED_IDENTITY_RECORD);
  assert.equal(bytes, core.canonicalize(TP1_IDENTITY_RECORD));
  assert.equal(core.sha256Hex(bytes), TP1_IDENTITY_RECORD_DIGEST);
  return TP1_IDENTITY_RECORD_DIGEST;
});
await check('constant', () => {
  const text = read(join(root, 'node_modules/@kynesyslabs/dacs-client/src/dacs/purchase-admission-state.mjs'));
  const matches = [...text.matchAll(/^export const PURCHASE_ADMISSION = '([^']*)';$/gm)];
  assert.equal(matches.length, 1);
  const value = matches[0][1];
  const expected = version === '0.1.0-alpha.1' ? 'testnet-tp1' : 'held';
  return { line: matches[0][0], value, ...(value === expected ? {} : { error: 'wrong admission' }) };
});
const setting = SWITCHES.find(item => item.env === 'DACS_SDK_PURCHASES');
report.switch = { default: setting.default, deploy: setting.deployValue };
report.ceiling = client.PAID_WRITE_FEE_CEILING_OS ?? 'absent';
db.close();
console.log(JSON.stringify(report));
if (version === '0.1.0-alpha.1' && (Object.values(report).some(item => item === 'absent' || item?.error)
    || report.imports.absent.length || report.admission.cause !== 'tp1_binding_required'
    || report.createPurchaseService.actionsAdmitted !== true || report.createProtocolPurchases.actionsAdmitted !== true
    || !report.createPurchaseService.passiveOnly.includes('nativePaymentLaneRead')
    || !report.createProtocolPurchases.passiveOnly.includes('readRetainedNativePaymentLane')
    || !report.recorder.includes('openRetainedCreateJournal') || setting.default !== 'off' || setting.deployValue !== 'off')) {
  process.exitCode = 1;
}
