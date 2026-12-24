// Checks the loader that starts the two real entries for a test: its options, the private folder, the terminal, and that nothing stays behind.
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createPageDriver as pageDriver} from '../helpers/page-driver.mjs';
import {createPageDriver, entryEnvironment, NODE_URL, preloadOptions, scenarioOf, startEntry, startUnderTerminal} from './entry-fixture-loader.mjs';

const probe = fileURLToPath(new URL('../helpers/terminal-probe.mjs', import.meta.url));
// The standalone entry reads its node address from DEMOS_RPC_URL.
const HELD = Object.freeze({entry: 'standalone', activation: 'held', identity: 'testnet', directoryScenario: 'supported', dailyCapDem: 200, stop: 'none', stateDir: 'directory',
  legacyRpcOnly: true, preloadFault: 'none'});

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
  const order = text => [...text.matchAll(/--import="file:[^"]*\/([^/"]+)"/g)].map(([, name]) => name), hooks = ['entry-node-hook.mjs', 'keystore-sign-hook.mjs', 'entry-observe-hook.mjs'];
  assert.deepEqual(order(preloadOptions({activation: 'none'})), hooks);
  assert.deepEqual(order(preloadOptions({activation: 'held'})), ['activation-hook.mjs', ...hooks]);
  for (const [index, omit] of ['node', 'sign', 'observe'].entries()) assert.deepEqual(order(preloadOptions({activation: 'none', omit: [omit]})), hooks.toSpliced(index, 1));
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
      const shown = [(await links.next()).value, (await links.next()).value];
      await program.sync();
      const [{env: seen, files, pid}] = program.messages;
      assert.deepEqual(programEnv(seen), env);
      assert.deepEqual([seen.DACS_CHAIN_RPC_URL, seen.DEMOS_RPC_URL, seen.DEMOS_DAILY_CAP_DEM, seen.DEMO_MASTER], legacyRpcOnly ? [undefined, NODE_URL, String(dailyCapDem), undefined]
        : [NODE_URL, undefined, String(dailyCapDem), undefined]);
      assert.deepEqual([shown, program.messages.length, await program.started], [[link('A'), link('B')], 1, pid]);
      assert.deepEqual(files.filter(file => /ptmx|\/pts\//.test(file)), [], 'no terminal descriptor');
      stdin.write('echo');
      assert.deepEqual([String(await stdout.iterator({destroyOnReturn: false}).next().then(({value}) => value)), String(stderr.read())], ['echo', 'started']);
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
