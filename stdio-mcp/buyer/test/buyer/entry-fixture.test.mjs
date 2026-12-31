// Checks the loader that starts the two real entries for a test: its options, the private folder, the terminal, and that nothing stays behind.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {STDIO_PURCHASE_ACTIVATION} from '../../src/activation.mjs';
import {TOOL_NAMES} from '../../src/server.mjs';
import {createPageDriver as pageDriver} from '../helpers/page-driver.mjs';
import {readBuyerTestCounts, readBuyerTestEvents} from '../helpers/test-counts.mjs';
import {createPageDriver, entryEnvironment, NODE_URL, preloadOptions, scenarioOf, startEntry, startUnderTerminal} from './entry-fixture-loader.mjs';

const probe = fileURLToPath(new URL('../helpers/terminal-probe.mjs', import.meta.url));
const ZERO = {artifactSignatures: 0, rpcAuthenticatedRequests: 0, dispatches: {confirm: 0, broadcast: 0}, unexpectedRequests: []};
// The standalone entry reads its node address from DEMOS_RPC_URL.
const HELD = Object.freeze({entry: 'standalone', activation: 'held', identity: 'testnet', directoryScenario: 'supported', dailyCapDem: 200, stop: 'none', stateDir: 'directory',
  legacyRpcOnly: true, preloadFault: 'none'});
const unavailable = {message: 'approval unavailable'};

/** Lets the loader work in a folder of this test. Returns its path. */
function workFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), 'entry-test-')), before = process.env.TMPDIR;
  process.env.TMPDIR = folder;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(folder, {recursive: true, force: true});
  });
  return folder;
}
/** The environments of the running processes that work in this folder, by process number. */
function runningIn(folder) {
  return readdirSync('/proc').filter(name => /^\d+$/.test(name) && name !== String(process.pid)).flatMap(pid => {
    try {
      const settings = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]);
      return settings.some(([, value]) => value.startsWith(folder)) ? [Object.fromEntries(settings)] : [];
    } catch { return []; }
  });
}
const children = () => readFileSync(`/proc/self/task/${process.pid}/children`, 'utf8').trim();
/** Requires that no process and no file of a start is left. */
function nothingLeft(folder) {
  assert.deepEqual([readdirSync(folder), runningIn(folder), children()], [[], [], '']);
}
/** Runs the work on each item, two at a time. */
async function inPairs(items, work) {
  for (let at = 0; at < items.length; at += 2) await Promise.all(items.slice(at, at + 2).map(work));
}
async function withEntry(options, work) {
  const entry = await startEntry({...HELD, ...options});
  try { return await work(entry); } finally { await entry.close(); }
}
/** The answer of a call that has to answer by itself. */
const soon = answer => Promise.race([answer, wait(5_000, undefined, {ref: false}).then(() => { throw new Error('no answer in time'); })]);
const programEnv = env => Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('NODE_CHANNEL_')));

test('the loader refuses wrong options before it makes a file or starts a process', async t => {
  const folder = workFolder(t), refused = (given, message) => assert.rejects(startEntry(given), {name: 'TypeError', message}, message);
  let reads = 0;
  for (const given of [undefined, null, 'x', [], Object.create(HELD), {...HELD, more: 1}, {...HELD, [Symbol('x')]: 1}, Object.defineProperty({...HELD}, 'entry', {get() { reads++; return 'plugin'; }})]) {
    await refused(given, 'invalid options');
  }
  assert.equal(reads, 0);
  const wrong = {entry: ['other', undefined], activation: ['testnet', true], identity: ['devnet', null], directoryScenario: ['Supported', 0], dailyCapDem: ['200', 11, 200n], stop: ['kill', false],
    stateDir: ['none', ''], legacyRpcOnly: ['true', 1, undefined], preloadFault: ['drop', null]};
  assert.deepEqual(Object.keys(wrong), Object.keys(HELD));
  for (const [name, values] of Object.entries(wrong)) {
    const {[name]: left, ...missing} = HELD;
    assert.notEqual(left, undefined);
    for (const given of [missing, ...values.map(value => ({...HELD, [name]: value}))]) await refused(given, `invalid ${name}`);
  }
  await refused({...HELD, entry: 'x', stop: 'x'}, 'invalid entry');
  for (const stop of ['state-kill', 'state-stop', 'keystore-kill']) for (const stateDir of ['missing', 'file', 'symlink']) await refused({...HELD, stop, stateDir}, 'invalid stateDir');
  for (const preloadFault of ['drop-node-options', 'swap-activation']) await refused({...HELD, activation: 'none', preloadFault}, 'invalid preloadFault');
  nothingLeft(folder);
});

test('the hooks load in their order, and a fault or an omission changes only its own hook', () => {
  const order = text => [...text.matchAll(/--import="file:[^"]*\/([^/"]+)"/g)].map(([, name]) => name);
  const hooks = ['entry-node-hook.mjs', 'keystore-sign-hook.mjs', 'seller-connector-hook.mjs', 'entry-observe-hook.mjs'];
  assert.deepEqual(order(preloadOptions({activation: 'none'})), hooks);
  assert.deepEqual(order(preloadOptions({activation: 'held'})), ['activation-hook.mjs', ...hooks]);
  for (const [index, omit] of ['node', 'sign', 'seller', 'observe'].entries()) assert.deepEqual(order(preloadOptions({activation: 'none', omit: [omit]})), hooks.toSpliced(index, 1));
  const env = options => entryEnvironment({...HELD, ...options}, '/root'), plain = env({});
  const changes = other => Object.keys({...plain, ...other}).filter(name => plain[name] !== other[name]);
  assert.deepEqual([changes(env({preloadFault: 'drop-node-options'})), order(env({preloadFault: 'drop-node-options'}).NODE_OPTIONS)], [['NODE_OPTIONS'], hooks]);
  for (const [activation, other] of [['held', 'testnet-tp1'], ['testnet-tp1', 'held']]) {
    assert.equal(env({activation}).DACS_TEST_ACTIVATION_FIXTURE, activation);
    assert.equal(env({activation, preloadFault: 'swap-activation'}).DACS_TEST_ACTIVATION_FIXTURE, other);
  }
  assert.deepEqual([changes(env({activation: 'none'})), env({activation: 'none'}).DACS_TEST_ACTIVATION_FIXTURE], [['NODE_OPTIONS', 'DACS_TEST_ACTIVATION_FIXTURE'], undefined]);
  assert.deepEqual([changes(env({identity: 'mainnet'})), env({identity: 'mainnet'}).DACS_BUYER_TEST_IDENTITY], [['DACS_BUYER_TEST_IDENTITY'], 'mainnet']);
  assert.equal(createPageDriver, pageDriver);
});

test('a program under the terminal gets exactly its settings, and the parent gets its links, messages and output', async t => {
  const link = letter => `http://127.0.0.1:4567/a/${letter.repeat(43)}`, cases = [[false, 200], [false, 10], [true, 200], [true, 10]];
  await inPairs(cases, async ([legacyRpcOnly, dailyCapDem]) => {
    const root = mkdtempSync(join(tmpdir(), 'probe-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    writeFileSync(join(root, 'scenario.json'), JSON.stringify(scenarioOf('supported')));
    const env = entryEnvironment({...HELD, activation: 'none', legacyRpcOnly, dailyCapDem}, root);
    const program = startUnderTerminal({command: process.execPath, args: [probe, `text ${link('A')}${link('B')} and more`], env}), {links, stdin, stdout, stderr} = program;
    try {
      const shown = [(await soon(links.next())).value, (await soon(links.next())).value];
      await program.sync();
      const [{env: seen, files, pid}] = program.messages;
      assert.deepEqual(programEnv(seen), env);
      assert.deepEqual([seen.DACS_CHAIN_RPC_URL, seen.DEMOS_RPC_URL, seen.DEMOS_DAILY_CAP_DEM, seen.DEMO_MASTER], legacyRpcOnly ? [undefined, NODE_URL, String(dailyCapDem), undefined]
        : [NODE_URL, undefined, String(dailyCapDem), undefined]);
      assert.deepEqual([shown, program.messages.length, await program.started], [[link('A'), link('B')], 1, pid]);
      assert.deepEqual(files.filter(file => /ptmx|\/pts\//.test(file)), [], 'no terminal descriptor');
      stdin.write('echo');
      assert.deepEqual([String((await soon(stdout.iterator({destroyOnReturn: false}).next())).value), String(stderr.read())], ['echo', 'started']);
    } finally {
      assert.deepEqual(await program.stop(), {code: 0, signal: null, isLost: false, wasForced: false});
    }
  });
  assert.equal(children(), '');
});

test('a program that stays is ended by force, and one whose launcher is gone is ended with it', async t => {
  const env = {PATH: process.env.PATH, TMPDIR: workFolder(t)}, start = () => startUnderTerminal({command: process.execPath, args: [probe, '', 'stay'], env});
  const isGone = pid => assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
  const staying = start(), lost = start();
  await Promise.all([staying, lost].map(program => program.started.then(() => program.stderr.iterator({destroyOnReturn: false}).next())));
  await lost.sync();
  process.kill(lost.messages[0].parent, 'SIGKILL');
  assert.deepEqual(await lost.stop(), {code: null, signal: null, isLost: true, wasForced: false});
  assert.deepEqual(await staying.stop(), {code: null, signal: 'SIGKILL', isLost: false, wasForced: true});
  for (const program of [staying, lost]) isGone(await program.started);
  await assert.rejects(startUnderTerminal({command: '/no/such/program', args: [], env}).started, /the program did not start/);
  assert.equal(children(), '');
});

test('each stop option puts one marker in place once the entry runs', async t => {
  const folder = workFolder(t), places = {'state-kill': 'state/KILL', 'state-stop': 'state/STOP', 'keystore-kill': 'keys/KILL'};
  await inPairs(['none', ...Object.keys(places)], stop => withEntry({stop}, ({countsPath, client}) => {
    const found = Object.values(places).filter(place => lstatSync(join(dirname(countsPath), place), {throwIfNoEntry: false})?.isFile());
    assert.deepEqual(found, stop === 'none' ? [] : [places[stop]]);
    assert.equal(client.initializeResult.serverInfo.name, 'dacs-stdio-buyer');
  }));
  nothingLeft(folder);
});

test('each state folder option is in place after the start, and the first folder is kept aside', async t => {
  const folder = workFolder(t);
  await inPairs(['directory', 'missing', 'file', 'symlink'], stateDir => withEntry({stateDir}, ({countsPath, client}) => {
    const at = name => join(dirname(countsPath), name), found = lstatSync(at('state'), {throwIfNoEntry: false}), moved = lstatSync(at('state-moved'), {throwIfNoEntry: false});
    const kind = !found ? 'missing' : found.isDirectory() ? 'directory' : found.isFile() ? 'file' : found.isSymbolicLink() ? 'symlink' : 'other';
    assert.equal(kind, stateDir);
    if (stateDir === 'directory') assert.equal(moved, undefined); else assert.equal(moved?.isDirectory(), true);
    if (stateDir === 'symlink') {
      const target = lstatSync(readlinkSync(at('state')));
      assert.deepEqual([readlinkSync(at('state')), target.isDirectory(), target.mode & 0o777], [at('state-target'), true, 0o700]);
    }
    assert.ok(client.initializeResult.capabilities.tools);
  }));
  nothingLeft(folder);
});

test('the standalone entry starts, lists its tools and refuses a held purchase before any page', async t => {
  const folder = workFolder(t);
  await inPairs(['held', 'testnet-tp1', 'none'], activation => withEntry({activation}, async ({client, countsPath, page, close}) => {
    const root = dirname(countsPath), {listingPin: {listingId, version}, seller} = JSON.parse(readFileSync(join(root, 'scenario.json'), 'utf8'));
    assert.equal(client.initializeResult.serverInfo.name, 'dacs-stdio-buyer');
    assert.deepEqual((await client.listTools()).tools.map(({name}) => name), TOOL_NAMES);
    assert.deepEqual(runningIn(root).map(programEnv), [entryEnvironment({...HELD, activation}, root)]);
    await assert.rejects(soon(page.approve(1)), unavailable, 'no purchase was asked for');
    if (activation === 'held') {
      const answer = await client.callTool({name: 'dacs_buy', arguments: {listingId, version, seller}});
      assert.deepEqual([answer.isError, answer.structuredContent], [true, {code: 'funded_purchase_unavailable'}]);
      await assert.rejects(soon(page.approve(1)), unavailable, 'the purchase is over');
    }
    assert.deepEqual([page.seen, page.approved], [0, []]);
    assert.deepEqual(readBuyerTestCounts(countsPath), ZERO);
    assert.deepEqual(readBuyerTestEvents(countsPath), {armed: {network: true, staging: false, seller: true}, events: []});
    const ends = [close(), close()];
    assert.equal(ends[0], ends[1]);
    await ends[0];
    await assert.rejects(client.listTools(), {message: 'the test entry is closed'});
    await assert.rejects(soon(page.approve(1)), unavailable);
  }));
  nothingLeft(folder);
});

test('the plugin entry starts with the four purchase tools, refuses a held purchase before any page and ends in order', async t => {
  const folder = workFolder(t);
  const cases = [['held', true], ['testnet-tp1', false], ['none', false]];
  await inPairs(cases, ([activation, legacyRpcOnly]) => withEntry({entry: 'plugin', activation, legacyRpcOnly}, async ({client, countsPath, page, close}) => {
    const names = (await client.listTools()).tools.map(({name}) => name);
    assert.equal(client.initializeResult.serverInfo.name, 'demos-mcp');
    assert.ok(names.includes('demos_network_info'));
    assert.deepEqual(names.filter(name => TOOL_NAMES.includes(name)), TOOL_NAMES);
    assert.deepEqual(names.filter(name => name.startsWith('demos_dacs_')), []);
    if (activation === 'held') {
      const {listingPin: {listingId, version}, seller} = JSON.parse(readFileSync(join(dirname(countsPath), 'scenario.json'), 'utf8'));
      const answer = await client.callTool({name: 'dacs_buy', arguments: {listingId, version, seller}});
      assert.deepEqual([answer.isError, answer.structuredContent], [true, {code: 'funded_purchase_unavailable'}]);
      const status = await client.callTool({name: 'dacs_purchase_status', arguments: {purchaseId: 'pur_' + 'a'.repeat(16)}});
      assert.deepEqual([status.isError, status.structuredContent], [true, {code: 'purchase_not_found'}]);
      await assert.rejects(soon(page.approve(1)), unavailable, 'the purchase is over');
    }
    // No event: the wrapper of the plugin staged neither call for its own approval page.
    assert.deepEqual([page.seen, readBuyerTestCounts(countsPath), readBuyerTestEvents(countsPath)], [0, ZERO, {armed: {network: true, staging: true, seller: true}, events: []}]);
    const closing = close();
    assert.equal(close(), closing);
    await closing;
    await assert.rejects(client.listTools(), {message: 'the test entry is closed'});
    await assert.rejects(soon(page.approve(1)), unavailable);
  }));
  nothingLeft(folder);
});

test('a start whose activation is missing or another one is refused, and leaves nothing behind', async t => {
  const folder = workFolder(t), cases = ['standalone', 'plugin'].flatMap(entry => ['held', 'testnet-tp1'].flatMap(activation => ['drop-node-options', 'swap-activation'].map(preloadFault => ({entry, activation, preloadFault}))));
  const {spawn} = childProcess, starts = [];
  const spy = t.mock.method(childProcess, 'spawn', (...args) => {
    const child = spawn(...args), methods = [], {write} = child.stdin;
    starts.push(methods);
    t.mock.method(child.stdin, 'write', function (chunk, ...rest) {
      methods.push(JSON.parse(chunk).method);
      return write.call(this, chunk, ...rest);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  await inPairs(cases, async options => {
    const error = await startEntry({...HELD, ...options}).then(() => assert.fail('it started'), refused => refused);
    assert.deepEqual([error.message, error.cleanup], ['the activation read back is not the one asked for', undefined]);
  });
  nothingLeft(folder);
  assert.deepEqual(starts, cases.map(() => ['initialize', 'notifications/initialized']));
  assert.equal(STDIO_PURCHASE_ACTIVATION, 'testnet-tp1');
});

test('the standalone entry does not start with the chain address alone, and leaves nothing behind', async t => {
  const folder = workFolder(t), error = await startEntry({...HELD, legacyRpcOnly: false}).then(() => assert.fail('it started'), refused => refused);
  assert.deepEqual([error.message, error.cleanup], ['the test entry ended at its start with 1: Buyer startup refused', undefined]);
  nothingLeft(folder);
});
