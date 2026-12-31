// Run by hand, never by a test run: one whole purchase of the packed SDK archives that the locks name, buyer and seller, on the
// SDK's own scripted node. It uses no value and no real key, so it may be repeated, each time in a new consumer folder.
//
//   npm --prefix <sdk checkout> run seller:prepare -- <new consumer folder>
//   node stdio-mcp/buyer/test/live/scripted-node-purchase.mjs --sdk <sdk checkout> --archives <archive folder> --consumer <consumer folder>
//
// It shows that the archives fit together through a purchase. It shows nothing about a real node, a real wallet or a person's approval.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {candidateArchiveName} from '../../../../scripts/ci/sdk-input.mjs';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const SCOPE = '@kynesyslabs', PACKAGES = ['dacs', 'dacs-client', 'dacs-node'].map(name => `${SCOPE}/${name}`);
const LOCKS = ['http-mcp/package-lock.json', 'stdio-mcp/package-lock.json', 'stdio-mcp/buyer/package-lock.json'];
/** The files of the SDK's purchase world that no archive ships. Any other missing file stops the run. */
const WORLD_FILES = ['packages/dacs-client/src/devnet-demo/native-delivery.mjs'];
const CHILD_TIMEOUT_MS = 180_000;

const digest = (algorithm, file, encoding) => createHash(algorithm).update(readFileSync(file)).digest(encoding);
const records = packages => Object.fromEntries(PACKAGES.map(name => {
  const {version, integrity} = packages[`node_modules/${name}`] ?? {};
  return [name, {version, integrity}];
}));

/** Lists each core, client and node archive of `found`, a lock's packages table, that is missing or is not the one of `locked`. */
export function archiveProblems(locked, found) {
  const actual = records(found);
  return PACKAGES.flatMap(name => {
    const {version, integrity} = actual[name];
    if (!version || !integrity) return [`${name}: no archive is recorded`];
    return version === locked[name].version && integrity === locked[name].integrity ? [] : [`${name}: the archive is not the one in the lock`];
  });
}

/** The version and sha512 of the three archives, which must be the same in every lock of the checkout `repo`. */
export function lockedArchives(repo) {
  const [first, ...others] = LOCKS.map(file => JSON.parse(readFileSync(join(repo, file), 'utf8')).packages), locked = records(first);
  const problems = [first, ...others].flatMap(packages => archiveProblems(locked, packages));
  if (problems.length) throw new Error(`the locks differ: ${problems.join('; ')}`);
  return locked;
}

const filesOf = root => readdirSync(root, {recursive: true, withFileTypes: true}).filter(entry => entry.isFile())
  .map(entry => relative(root, join(entry.parentPath, entry.name))).filter(file => !file.startsWith('node_modules')).sort();

/** Lists the files that differ between an unpacked archive and its installed copy, in either direction. */
export function installProblems(unpacked, installed) {
  const [packed, present] = [unpacked, installed].map(root => new Map(filesOf(root).map(file => [file, digest('sha256', join(root, file), 'hex')])));
  return [...new Set([...packed.keys(), ...present.keys()])].filter(file => packed.get(file) !== present.get(file));
}

/** Copies the file or folder `from` to `to`. Throws, with nothing copied, when a file is there already. */
export function copyNew(from, to) {
  const present = existsSync(to) ? (readdirSync(from, {withFileTypes: true, recursive: true}).filter(entry => entry.isFile())
    .map(entry => relative(from, join(entry.parentPath, entry.name))).filter(file => existsSync(join(to, file)))) : [];
  if (present.length) throw new Error(`an installed file is there already: ${present[0]}`);
  cpSync(from, to, {recursive: true, errorOnExist: true, force: false});
}

/** Lists why the writes on the scripted node are not those of one purchase: one Agreement CREATE and one payment, each read back. */
export function purchaseProblems({writes, transcript}) {
  const agreements = writes.filter(({kind}) => kind === 'Agreement'), payments = writes.filter(({kind}) => kind === 'payment');
  return [
    ...(agreements.length === 1 ? [] : [`${agreements.length} Agreement CREATEs, not one`]),
    ...(payments.length === 1 ? [] : [`${payments.length} payments, not one`]),
    ...(agreements[0]?.hash === transcript.agreementCreateTxHash && payments[0]?.hash === transcript.paymentTxHash ? [] : ['the buyer names other transactions']),
    ...(writes.every(({included}) => included === true) ? [] : ['a write does not read back as included']),
  ];
}

function run(command, args, options = {}) {
  const {status, signal, error, stdout, stderr} = spawnSync(command, args, {encoding: 'utf8', maxBuffer: 1 << 26, ...options});
  if (error || status !== 0) throw new Error(`${command} ${args[0]}: ${error?.message ?? signal ?? `exit ${status}`}\n${stderr}`);
  return stdout;
}

// Runs in the consumer folder. The world compares the buyer's transcript with its own reading of the seller and the node.
const CHILD = `
  const {runCompletedPurchase} = await import(process.argv[1]);
  const {seller, node, jobId, close} = await runCompletedPurchase();
  const {observeCompletedPurchase} = await import(new URL('./completed-purchase-observer.mjs', process.argv[1]));
  const read = async (message, data) => (await (await node.fetch('https://node.invalid/', {body: JSON.stringify({method: 'nodeCall', params: [{message, data}]})})).json()).response;
  const writes = [];
  for (const [hash, {content}] of node.applied) {
    const {state} = await read('getTransactionStatus', {hash}), kind = content.type === 'native' ? 'payment' : content.data[1].metadata.artifactKind;
    writes.push({kind, hash, included: state === 'included' && (await read('getTxByHash', {hash})).hash === hash});
  }
  const result = {jobId, chainIdentity: node.chainIdentity, transcript: observeCompletedPurchase({seller, node, jobId}), writes};
  await close();
  process.stdout.write('\\n' + JSON.stringify(result));
`;

function main() {
  const {values: {sdk, archives, consumer}} = parseArgs({options: {sdk: {type: 'string'}, archives: {type: 'string'}, consumer: {type: 'string'}}});
  const locked = lockedArchives(REPO), stopOn = problems => { if (problems.length) throw new Error(`refused: ${problems.join('; ')}`); };
  const files = Object.fromEntries(PACKAGES.map(name => [name, join(archives, candidateArchiveName({name, version: locked[name].version}))]));
  const packed = Object.fromEntries(PACKAGES.map(name => [`node_modules/${name}`,
    {version: locked[name].version, integrity: `sha512-${digest('sha512', files[name], 'base64')}`}]));
  stopOn(archiveProblems(locked, packed));

  // The recipe's own archives take the place of the ones that the SDK's command packed for this folder.
  run('npm', ['install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund', '--cache', join(consumer, '.npm-cache'), ...Object.values(files)], {cwd: consumer});
  const unpacked = mkdtempSync(join(consumer, 'unpacked-')), at = name => join(consumer, 'node_modules', name);
  for (const name of PACKAGES) {
    run('tar', ['-xzf', files[name], '-C', unpacked]);
    stopOn(installProblems(join(unpacked, 'package'), at(name)).map(file => `${name}: the installed ${file} is not the one in the archive`));
    rmSync(join(unpacked, 'package'), {recursive: true});
  }

  for (const name of ['dacs-client', 'dacs-seller']) copyNew(join(sdk, 'packages', name, 'test'), join(at(`${SCOPE}/${name}`), 'test'));
  for (const file of WORLD_FILES) {
    const target = join(consumer, 'node_modules', SCOPE, file.slice('packages/'.length));
    if (existsSync(target)) throw new Error(`the archive ships ${file} now: take it off the list`);
    cpSync(join(sdk, file), target);
  }
  const world = pathToFileURL(join(at(`${SCOPE}/dacs-client`), 'test/helpers/completed-purchase-world.mjs')).href;
  const output = run(process.execPath, ['--no-warnings', '--input-type=module', '-e', CHILD, world], {cwd: consumer, timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL'});
  const purchase = JSON.parse(output.slice(output.lastIndexOf('\n')));
  stopOn(purchaseProblems(purchase));
  const {STDIO_PURCHASE_ACTIVATION: activation} = JSON.parse(run(process.execPath, ['--input-type=module', '-e',
    `process.stdout.write(JSON.stringify({...await import(${JSON.stringify(new URL('../../src/activation.mjs', import.meta.url).href)})}))`]));
  if (activation !== 'testnet-tp1') throw new Error('the shipped activation is not testnet-tp1');
  const seller = readdirSync(consumer).find(name => /^kynesyslabs-dacs-seller-.*\.tgz$/.test(name)), head = folder => run('git', ['-C', folder, 'rev-parse', 'HEAD']).trim();
  process.stdout.write(`${JSON.stringify({at: new Date().toISOString(), plugin: head(REPO), sdk: head(sdk), node: process.version, activation, archives: locked,
    sellerArchive: `sha512-${digest('sha512', join(consumer, seller), 'base64')}`, worldFiles: WORLD_FILES, ...purchase}, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
