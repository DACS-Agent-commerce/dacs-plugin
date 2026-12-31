import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
const {STDIO_PURCHASE_ACTIVATION} = await import('../../src/activation.mjs');
const {bindStdioTestnet, createGuards} = await import('../../src/guards.mjs');

function workspace(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'guards-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const stateDir = join(root, 'state'), keys = join(root, 'keys');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(keys);
  const target = join(keys, 'example'), keystorePath = join(root, 'current');
  fs.writeFileSync(target, '');
  fs.symlinkSync(target, keystorePath);
  const markers = [join(stateDir, 'KILL'), join(stateDir, 'STOP'), join(keys, 'KILL'), join(keys, 'STOP')];
  return {root, stateDir, target, keystorePath, markers};
}

function check(guards, stopped) {
  assert.equal(guards.stopCheck(), stopped);
  assert.equal(guards.effectsStopped(), true);
  assert.equal(guards.effectsStoppedReason(), stopped ? 'kill' : 'plugin_held');
}

function failRead(t, file, code, guards) {
  const original = fs.lstatSync;
  const mock = t.mock.method(fs, 'lstatSync', (path, ...options) => {
    if (path === file) throw Object.assign(new Error('read failed'), {code});
    return original(path, ...options);
  });
  syncBuiltinESMExports();
  try {
    check(guards, true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

test('the stop check stops on each kill file, a bad state directory, a missing keystore path or a failed filesystem read, and allows only when no source stops', t => {
  const options = workspace(t);
  const {root, target, markers, stateDir} = options;
  const guards = createGuards(options);
  for (const marker of markers) {
    check(guards, false);
    fs.writeFileSync(marker, '');
    check(guards, true);
    fs.unlinkSync(marker);
  }
  const alias = join(root, 'alias');
  fs.symlinkSync(stateDir, alias);
  for (const dir of [alias, alias + '/', join(root, 'missing'), target, 'relative', 2, '', undefined]) {
    check(createGuards({...options, stateDir: dir}), true);
  }
  fs.symlinkSync(root, join(root, 'parent'));
  check(createGuards({...options, stateDir: join(root, 'parent/state')}), false);
  failRead(t, stateDir, 'EACCES', guards);
  failRead(t, stateDir, 'EIO', guards);
  const loop = join(root, 'loop');
  fs.symlinkSync(loop, loop);
  for (const path of [undefined, '', 1, join(root, 'missing'), loop]) {
    check(createGuards({...options, keystorePath: path}), true);
  }
});

test('the stop check looks in the folder the keystore path led to at the start and in the one it leads to now, and stops while it leads nowhere', t => {
  const {root, stateDir, keystorePath, target} = workspace(t), [other, third] = ['other', 'third'].map(name => join(root, name));
  for (const folder of [other, third]) { fs.mkdirSync(folder); fs.writeFileSync(join(folder, 'example'), ''); }
  const leadTo = path => { fs.unlinkSync(keystorePath); fs.symlinkSync(path, keystorePath); }, guards = createGuards({stateDir, keystorePath});
  for (const marker of ['KILL', 'STOP']) {
    // The link moves to a folder with a stop file.
    fs.writeFileSync(join(other, marker), '');
    check(guards, false);
    leadTo(join(other, 'example'));
    check(guards, true);
    fs.unlinkSync(join(other, marker));
    check(guards, false);
    // The stop file is in the folder that the link moved away from.
    fs.writeFileSync(join(root, 'keys', marker), '');
    check(guards, true);
    leadTo(join(third, 'example'));
    check(guards, true);
    fs.unlinkSync(join(root, 'keys', marker));
    check(guards, false);
    leadTo(join(root, 'missing'));
    check(guards, true);
    leadTo(target);
    check(guards, false);
  }
  // Without the folder of the start there is no answer, also when the path leads somewhere later.
  leadTo(join(root, 'missing'));
  const late = createGuards({stateDir, keystorePath});
  leadTo(target);
  check(late, true);
  // A caller that resolved the path itself says where it led, and the path may have moved since.
  fs.writeFileSync(join(other, 'STOP'), '');
  check(createGuards({stateDir, keystorePath, startedPath: join(other, 'example')}), true);
  check(createGuards({stateDir, keystorePath, startedPath: target}), false);
});

test('the stop check treats every kind of marker entry as stopped, reads the keystore path fresh on every call, and refuses malformed options', t => {
  const options = workspace(t);
  for (const value of [undefined, null, 2, 'invalid', {}, Object.assign(() => {}, options)]) {
    check(createGuards(value), true);
  }
  const {root, target, markers, keystorePath} = options;
  const guards = createGuards(options);
  const entries = [
    path => fs.writeFileSync(path, ''), path => fs.writeFileSync(path, 'stop'),
    path => fs.symlinkSync(target, path), path => fs.mkdirSync(path),
    path => fs.symlinkSync(join(root, 'missing'), path), path => execFileSync('mkfifo', [path]),
  ];
  for (const marker of markers) {
    for (const create of entries) {
      check(guards, false);
      create(marker);
      check(guards, true);
      fs.rmSync(marker, {recursive: true});
    }
    for (const code of ['ENAMETOOLONG', 'EACCES']) failRead(t, marker, code, guards);
  }
  const next = join(root, 'next');
  fs.writeFileSync(next, '');
  fs.writeFileSync(join(root, 'KILL'), '');
  check(guards, false);
  fs.unlinkSync(keystorePath);
  fs.symlinkSync(next, keystorePath);
  check(guards, true);
});

test("the testnet binding uses only the SDK's approved record, and any record, profile, identity or refused-identity option is refused before the authority is read", async () => {
  let calls = 0;
  const local = {endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test', connectionId: 'test'};
  const chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  const readAuthority = async ({sessionId}) => {
    calls++;
    return {local, chainIdentity, sessionId, participants: [], provenance: 'test'};
  };
  const clean = {local, readAuthority};
  const invalid = {name: 'TypeError', message: 'binding_options_invalid'};
  for (const key of ['record', 'profile', 'identity', 'refusedChainIdentities', 'unknown', Symbol('other')]) {
    await assert.rejects(bindStdioTestnet({...clean, [key]: undefined}), invalid);
  }
  for (const value of [null, undefined, [], 1, Object.create(clean), Object.defineProperty({...clean}, 'extra', {value: 1})]) {
    await assert.rejects(bindStdioTestnet(value), invalid);
  }
  assert.equal(calls, 0);
  await assert.rejects(bindStdioTestnet({local: {}, readAuthority}), {code: 'tp1_local_binding_invalid'});
  await assert.rejects(bindStdioTestnet({local}), {code: 'tp1_authority_required'});
  const binding = await bindStdioTestnet(clean);
  assert.equal(calls, 1);
  assert.equal(binding.profile.chainIdentity, chainIdentity);
  assert.equal(binding.profile.pinVersion, TP1_APPROVED_IDENTITY_RECORD.pinVersion);
  assert.deepEqual(binding.local, local);
});

const buyer = fileURLToPath(new URL('../..', import.meta.url));
const hook = fileURLToPath(new URL('../helpers/activation-hook.mjs', import.meta.url));
function activationChild(options, env, program) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, '--', '--activation=held'], {
      cwd: buyer, timeout: 15_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {...process.env, NODE_OPTIONS: '', ...env, OPTIONS: JSON.stringify(options)},
    });
    const messages = [];
    let stdout = '', stderr = '';
    child.on('message', value => messages.push(value));
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({status, messages, stdout, stderr}));
  });
}

const inspectActivation = `
  import {STDIO_PURCHASE_ACTIVATION} from './src/activation.mjs';
  import {createGuards} from './src/guards.mjs';
  const guards = createGuards({...JSON.parse(process.env.OPTIONS), activation: 'held'});
  process.stdout.write(JSON.stringify([STDIO_PURCHASE_ACTIVATION, guards.effectsStopped(), guards.effectsStoppedReason()]));
`;

test('the activation constant cannot be changed by an option, an environment variable or an argument', async t => {
  assert.equal(STDIO_PURCHASE_ACTIVATION, 'held', 'the value of this file');
  const child = await activationChild(workspace(t), {STDIO_PURCHASE_ACTIVATION: 'held'}, inspectActivation);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ['testnet-tp1', false, null], 'the package ships with purchases on');
});

test('a test-only activation preload reaches a child and leaves the shipped default on', async t => {
  const options = workspace(t);
  const env = {NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'held', NODE_OPTIONS: `--import="${hook}"`};
  const off = await activationChild(options, env, inspectActivation);
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(off.messages, [{kind: 'dacs-test-activation', shippedValue: 'testnet-tp1', activationValue: 'held'}]);
  assert.deepEqual(JSON.parse(off.stdout), ['held', true, 'plugin_held']);
  const normal = await activationChild(options, {}, inspectActivation);
  assert.equal(normal.status, 0, normal.stderr);
  assert.deepEqual(normal.messages, []);
  assert.deepEqual(JSON.parse(normal.stdout), ['testnet-tp1', false, null]);
  for (const change of [{NODE_ENV: 'production'}, {DACS_TEST_ACTIVATION_FIXTURE: 'other'}]) {
    const refused = await activationChild(options, {...env, ...change}, inspectActivation);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /test activation refused/);
    assert.equal(refused.stdout, '');
  }
});
