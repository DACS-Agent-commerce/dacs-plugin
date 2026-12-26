import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {candidateArchiveName, checkSdkInput, neededSdkArchiveRecords} from '../../../../scripts/ci/sdk-input.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const candidateDir = process.env.DACS_BUYER_CANDIDATE_DIR;
const cache = process.env.DACS_BUYER_NPM_CACHE;
const prepare = 'buyer';

function run(cwd, command, args, expected = 0) {
  const child = spawnSync(command, args, {
    cwd, encoding: 'utf8', input: '', timeout: 120_000, killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH, HOME: cwd, DEMOS_STATE_DIR: join(cwd, 'state'),
      npm_config_cache: cache, npm_config_offline: 'true', npm_config_ignore_scripts: 'true',
      npm_config_audit: 'false', npm_config_fund: 'false',
    },
  });
  assert.ifError(child.error);
  assert.equal(child.status, expected, child.stderr);
  if (expected) assert.equal(child.stdout, '');
  return child;
}

async function verifiedInputs() {
  assert.ok(candidateDir, 'DACS_BUYER_CANDIDATE_DIR is required');
  const result = await checkSdkInput({prepare, candidateDir});
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const records = await neededSdkArchiveRecords({prepare});
  const archives = new Set();
  for (const record of records) {
    const name = candidateArchiveName(record);
    const archive = join(candidateDir, name);
    const bytes = readFileSync(archive);
    assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), record.integrity, name);
    const manifest = JSON.parse(run(root, 'tar', ['-xOf', archive, 'package/package.json']).stdout);
    assert.equal(manifest.name, record.name);
    assert.equal(manifest.version, record.version);
    archives.add(name);
  }
  assert.equal(archives.size, 4);
}

test('Both dependency roots use the verified SDK archives', verifiedInputs);

test('Only the verified candidate installs and launches.', async t => {
  await verifiedInputs();
  assert.ok(cache && existsSync(cache), 'DACS_BUYER_NPM_CACHE must contain the offline cache for both installs');
  const dir = mkdtempSync(join(tmpdir(), "plugin 'install-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const checkout = join(dir, 'checkout');
  for (const path of run(root, 'git', ['ls-files', '-z']).stdout.split('\0').filter(Boolean)) {
    const target = join(checkout, path);
    mkdirSync(dirname(target), {recursive: true});
    copyFileSync(join(root, path), target);
  }
  for (const path of ['dist', 'buyer/dist']) assert.equal(existsSync(join(checkout, path)), false);
  const npm = (where, ...args) => run(where, 'npm', args);
  const start = (where, expected = 0) => run(where, process.execPath, ['scripts/launch.mjs'], expected);
  const launch = where => assert.match(start(where).stderr, /network=testnet/);
  const quote = path => "'" + path.replaceAll("'", "'\\''") + "'";
  const rebuild = where => {
    npm(where, 'ci');
    npm(where, 'ci', '--prefix', 'buyer');
    npm(where, 'run', 'build');
  };
  await t.test('A fresh checkout stages its buyer files and launches after the documented install', () => {
    const command = 'cd ' + quote(checkout) + ' && npm ci && npm ci --prefix buyer && npm run build';
    assert.ok(start(checkout, 1).stderr.includes(command + '\n'));
    rebuild(checkout);
    launch(checkout);
    const staged = join(checkout, 'buyer/dist/config.js');
    assert.deepEqual(readFileSync(staged), readFileSync(join(checkout, 'dist/config.js')));
    rmSync(staged);
    const diagnostic = start(checkout, 1).stderr;
    assert.ok(diagnostic.includes('buyer/dist/config.js') && diagnostic.includes(command + '\n'));
    rebuild(checkout);
    launch(checkout);
  });
  const packed = join(dir, 'package');
  await t.test('Installing the plugin in an empty directory uses only the built files and pinned dependencies', () => {
    const [archive] = JSON.parse(npm(checkout, 'pack', '--json', '--pack-destination', dir).stdout);
    run(dir, 'tar', ['-xzf', archive.filename]);
    const lock = join(packed, 'package-lock.json');
    assert.equal(existsSync(lock), false);
    const missing = start(packed, 1).stderr;
    assert.match(missing, /Install the plugin again/);
    assert.doesNotMatch(missing, /npm (ci|run)/);
    copyFileSync(join(root, 'package-lock.json'), lock);
    npm(packed, 'ci', '--omit=dev');
    npm(packed, 'ci', '--prefix', 'buyer');
    rmSync(lock);
    launch(packed);
    copyFileSync(join(root, 'buyer/test/helpers/installed-client-exports.mjs'), join(packed, 'buyer/installed-client-exports.mjs'));
    run(packed, process.execPath, ['buyer/installed-client-exports.mjs']);
  });
  await t.test('A packed plugin prints a command that works in it.', () => {
    const modules = join(packed, 'buyer/node_modules');
    const core = join(modules, '@kynesyslabs/dacs');
    for (const change of [
      () => rmSync(core, {recursive: true}),
      () => writeFileSync(join(core, 'package.json'), JSON.stringify({name: '@kynesyslabs/dacs', version: '0.0.0'})),
      () => rmSync(modules, {recursive: true}),
    ]) {
      change();
      const message = start(packed, 1).stderr;
      const command = message.split('\n').find(line => line.startsWith('  cd '));
      assert.equal(command, '  cd ' + quote(packed) + ' && npm ci --prefix buyer');
      assert.doesNotMatch(message, /npm run|npm ci &&/);
      npm(packed, 'ci', '--prefix', 'buyer');
      launch(packed);
    }
    rmSync(join(packed, 'buyer/dist/config.js'));
    const reinstall = start(packed, 1).stderr;
    assert.match(reinstall, /buyer\/dist\/config\.js/);
    assert.match(reinstall, /Install the plugin again/);
    assert.doesNotMatch(reinstall, /npm (run|ci)/);
  });
});
