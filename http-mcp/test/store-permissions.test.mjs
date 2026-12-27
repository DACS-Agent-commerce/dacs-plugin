import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startupFailure } from '../src/sdk/enabled-bin-startup.mjs';
import { checkStoreDirectories, openDatabase } from '../src/store/database.mjs';

const fileFixtures = process.argv[2] === 'file-fixtures';
const mode = path => fs.statSync(path).mode & 0o777;
const files = path => [path, path + '-wal', path + '-shm'];
const bin = fileURLToPath(new URL('../bin/dacs-chatgpt-plugin.mjs', import.meta.url));
const writable = 'DACS_DATA_DIR is writable by group or others. Use a directory owned by the server user with mode 0700.';
const separate = 'Give the database its own directory owned by the server user with mode 0700.';
const writableDatabase = `The database directory is writable by group or others. ${separate}`;
const warning = 'DACS_DATA_DIR allows group or other access. Recommended mode is 0700.';

function folder(t) {
  const root = fs.mkdtempSync(join(fileFixtures ? process.argv[3] : tmpdir(), 'store-rights-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}

function contents(dir) {
  return fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(join(dir, name))]);
}

function refuse(dir, path, message) {
  const before = contents(dir);
  assert.throws(() => openDatabase(path), error => {
    assert.equal(startupFailure(error), `startup error: ${message}`);
    return true;
  });
  assert.deepEqual(contents(dir), before);
}

function fixture(t, path, version) {
  const db = version ? new DatabaseSync(path) : openDatabase(path);
  t.after(() => db.close());
  if (version) db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '${version}')`);
  for (const file of files(path)) fs.chmodSync(file, 0o644);
  assert.deepEqual(files(path).map(mode), [0o644, 0o644, 0o644]);
}

function sharedFile(path, data) {
  fs.writeFileSync(path, data, { mode: 0o644 });
  fs.chmodSync(path, 0o644);
  assert.equal(mode(path), 0o644);
}

function mockFs(t, method, implementation) {
  const original = fs[method];
  const mock = t.mock.method(fs, method, (...args) => implementation(original, ...args));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

// Exercise each umask in its own process. Observe the creation descriptor before SQLite opens the file.
if (process.argv[2] === 'create-store') {
  const path = process.argv[3];
  const mask = Number(process.argv[4]);
  process.umask(mask);
  const open = fs.openSync;
  const created = [];
  fs.openSync = (file, flags, rights) => {
    const fd = open(file, flags, rights);
    if (file === path) created.push([flags, fs.fstatSync(fd).mode & 0o777]);
    return fd;
  };
  syncBuiltinESMExports();
  for (let start = 1; start <= 2; start++) {
    const db = openDatabase(path);
    try {
      db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('start', String(start));
      assert.deepEqual(files(path).map(mode), [0o600, 0o600, 0o600]);
    } finally {
      db.close();
    }
  }
  assert.deepEqual(created, [['wx', 0o600 & ~mask]]);
  process.exit(0);
}

function createStore(path, mask, action = 'create-store') {
  // Give the child its own test output so assertion messages reach the parent.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url),
    action, path, String(mask)], { env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr + child.stdout);
  if (action === 'file-fixtures') assert.ok(child.stdout.length > 0);
}

if (fileFixtures) {
  process.umask(Number(process.argv[4]));
  assert.equal(process.umask(), 0o077);
} else {
  test('database and side file fixtures run under umask 077 and clean up their directories', t => {
    const dir = folder(t);
    createStore(dir, 0o077, 'file-fixtures');
    assert.deepEqual(fs.readdirSync(dir), []);
  });

test('two first starts share the database created by the winner of exclusive creation', t => {
  const path = join(folder(t), 'state.sqlite');
  let started = false;
  mockFs(t, 'openSync', (open, file, ...args) => {
    if (file === path && !started) {
      started = true;
      const winner = openDatabase(path);
      t.after(() => winner.close());
      winner.exec("INSERT INTO meta VALUES ('start', 'first')");
    }
    return open(file, ...args);
  });
  const db = openDatabase(path);
  try {
    assert.equal(started, true);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'start'").get().value, 'first');
    assert.deepEqual(files(path).map(mode), [0o600, 0o600, 0o600]);
  } finally {
    db.close();
  }
});

for (const mask of [0o022, 0o000, 0o777]) {
  test(`new and reopened stores have private files under umask ${mask.toString(8).padStart(3, '0')}`, t => {
    const root = folder(t), path = join(root, 'state.sqlite');
    fs.chmodSync(root, 0o755);
    createStore(path, mask);
    assert.equal(mode(root), 0o755);
  });
}

test('new directories are private and memory stores need no directory', t => {
  const dir = join(folder(t), 'new');
  const memory = openDatabase(':memory:');
  assert.equal(memory.prepare('PRAGMA database_list').get().file, '');
  memory.close();
  assert.equal(fs.existsSync(dir), false);
  openDatabase(join(dir, 'state.sqlite')).close();
  assert.equal(mode(dir), 0o700);
});

for (const version of [null, 3]) {
  test(`existing ${version ? 'older' : 'current'} database and WAL files are private on open`, t => {
    const dir = folder(t), path = join(dir, 'state.sqlite');
    fixture(t, path, version);
    const before = [path, path + '-wal'].map(file => fs.readFileSync(file));
    if (version) assert.throws(() => openDatabase(path), { code: 'unsupported_state_schema_version' });
    else openDatabase(path).close();
    assert.deepEqual(files(path).map(mode), [0o600, 0o600, 0o600]);
    assert.deepEqual([path, path + '-wal'].map(file => fs.readFileSync(file)), before);
  });
}

for (const rights of [0o775, 0o777]) {
  test(`a writable directory with mode ${rights.toString(8)} is refused through its own name and a link`, t => {
    const root = folder(t), dir = join(root, 'data'), link = join(root, 'link');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, rights);
    fs.symlinkSync(dir, link, 'dir');
    refuse(dir, join(dir, 'state.sqlite'), writableDatabase);
    fs.writeFileSync(join(dir, 'state.sqlite'), 'retained');
    refuse(dir, join(link, 'state.sqlite'), writableDatabase);
    assert.equal(mode(dir), rights);
  });
}

test('the startup line identifies a file mode error without its path', t => {
  const dir = folder(t), path = join(dir, 'state.sqlite');
  fixture(t, path, 3);
  mockFs(t, 'chmodSync', () => { throw Object.assign(new Error(path), { code: 'EPERM' }); });
  refuse(dir, path, 'Cannot set the state database to 0600 (EPERM).');
  assert.deepEqual(files(path).map(mode), [0o644, 0o644, 0o644]);
});

for (const entry of ['directory', 'state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm']) {
  test(`ownership of the ${entry} is checked before any file modes change`, t => {
    const dir = folder(t), path = join(dir, 'state.sqlite');
    fixture(t, path, 3);
    const foreign = entry === 'directory' ? dir : join(dir, entry);
    const stat = (original, file, ...args) => {
      const result = original(file, ...args);
      if (file === foreign) result.uid++;
      return result;
    };
    mockFs(t, 'statSync', stat);
    mockFs(t, 'lstatSync', stat);
    const message = entry === 'directory'
      ? `The database directory belongs to another user. ${separate}`
      : 'The state database or a side file belongs to another user. Start as its owner. The server will then set existing files to mode 0600.';
    if (entry === 'directory') {
      assert.throws(() => checkStoreDirectories({ dataDir: dir, databasePath: path }), {
        code: 'state_database_permissions',
        message: 'DACS_DATA_DIR belongs to another user. Use a directory owned by the server user with mode 0700.',
      });
    }
    refuse(dir, path, message);
    assert.deepEqual(files(path).map(mode), [0o644, 0o644, 0o644]);
  });
}

async function start(t, dir, databasePath) {
  const env = { DACS_PUBLIC_ORIGIN: 'https://example.invalid', DACS_OAUTH_COOKIE_KEYS: 'test-only-cookie-placeholder'.repeat(2),
    DACS_DATA_DIR: dir, DACS_DATABASE_PATH: databasePath, DACS_SDK_PURCHASES: 'off', HOST: '127.0.0.1', PORT: '0' };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', bin], {
    env, timeout: 60_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let stdout = '', stderr = '', listening = false;
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => {
    stderr += data;
    if (!listening && stderr.includes('"event":"listening"')) {
      listening = true;
      child.kill('SIGTERM');
    }
  });
  const [status, signal] = await once(child, 'close');
  assert.equal(signal, null, stderr);
  assert.equal(stdout, '');
  return { status, listening, stderr };
}

for (const rights of [0o700, 0o755]) {
  test(`the server starts in mode ${rights.toString(8)} and reports shared access once`, async t => {
    const dir = folder(t);
    fs.chmodSync(dir, rights);
    const { status, listening, stderr } = await start(t, dir);
    assert.equal(status, 0, stderr);
    assert.equal(listening, true);
    const lines = stderr.trimEnd().split('\n').filter(line => !/"event":"(listening|shutdown)"/.test(line));
    assert.deepEqual(lines, rights === 0o700 ? [] : [warning]);
    assert.equal(mode(dir), rights);
  });
}

test('a linked data directory with mode 0755 gives one warning for its database directory', t => {
  const root = folder(t), dir = join(root, 'data'), link = join(root, 'link');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o755);
  fs.symlinkSync(dir, link, 'dir');
  assert.equal(checkStoreDirectories({ dataDir: link, databasePath: join(dir, 'state.sqlite') }), warning);
  assert.equal(mode(dir), 0o755);
});

test('the data directory is checked before creating a database at a separate path', async t => {
  const dir = folder(t), other = folder(t);
  fs.chmodSync(dir, 0o777);
  const result = await start(t, dir, join(other, 'state.sqlite'));
  assert.deepEqual(result, { status: 2, listening: false, stderr: `startup error: ${writable}\n` });
  assert.deepEqual(contents(dir), []);
  assert.deepEqual(contents(other), []);
});

test('the server checks the target directory of a linked default database', async t => {
  const dir = folder(t), other = folder(t), path = join(other, 'state.sqlite');
  fs.writeFileSync(path, 'retained');
  fs.symlinkSync(path, join(dir, 'dacs-chatgpt.sqlite'));
  fs.chmodSync(other, 0o777);
  const result = await start(t, dir);
  assert.deepEqual(result, { status: 2, listening: false, stderr: `startup error: ${writableDatabase}\n` });
  assert.equal(fs.readFileSync(path, 'utf8'), 'retained');
  assert.equal(mode(other), 0o777);
});

test('a writable directory for DACS_DATABASE_PATH gets guidance for a dedicated directory', async t => {
  const dir = folder(t), other = folder(t);
  fs.chmodSync(other, 0o775);
  const databasePath = join(other, 'state.sqlite');
  assert.throws(() => checkStoreDirectories({ dataDir: dir, databasePath }), {
    code: 'state_database_permissions', message: writableDatabase,
  });
  const result = await start(t, dir, databasePath);
  const message = `The DACS_DATABASE_PATH directory is writable by group or others. ${separate}`;
  assert.deepEqual(result, { status: 2, listening: false, stderr: `startup error: ${message}\n` });
  assert.deepEqual(contents(dir), []);
  assert.deepEqual(contents(other), []);
  assert.equal(mode(other), 0o775);
});

test('startup reports each distinct shared directory once', async t => {
  const dir = folder(t), other = folder(t);
  fs.chmodSync(dir, 0o755);
  fs.chmodSync(other, 0o755);
  const { status, listening, stderr } = await start(t, dir, join(other, 'state.sqlite'));
  assert.equal(status, 0, stderr);
  assert.equal(listening, true);
  const lines = stderr.trimEnd().split('\n').filter(line => !/"event":"(listening|shutdown)"/.test(line));
  assert.deepEqual(lines, [warning, `The DACS_DATABASE_PATH directory allows group or other access. ${separate}`]);
  assert.deepEqual([mode(dir), mode(other)], [0o755, 0o755]);
});

test('a shared directory for DACS_DATABASE_PATH gets one warning after startup', async t => {
  const dir = folder(t), other = folder(t);
  fs.chmodSync(other, 0o755);
  const { status, listening, stderr } = await start(t, dir, join(other, 'state.sqlite'));
  assert.equal(status, 0, stderr);
  assert.equal(listening, true);
  const lines = stderr.trimEnd().split('\n').filter(line => !/"event":"(listening|shutdown)"/.test(line));
  assert.deepEqual(lines, [`The DACS_DATABASE_PATH directory allows group or other access. ${separate}`]);
  assert.equal(mode(other), 0o755);
});

}

// These cases run here and in the isolated process with the restrictive mask.
for (const suffix of ['-wal', '-shm', '-journal']) {
  test(`startup continues when SQLite removes ${suffix} before the mode change`, t => {
    const dir = folder(t), path = join(dir, 'state.sqlite'), side = path + suffix;
    const db = openDatabase(path);
    try {
      db.exec("INSERT INTO meta VALUES ('start', 'first')");
    } finally {
      db.close();
    }
    assert.equal(mode(path), 0o600);
    sharedFile(side, '');
    let removed = false;
    mockFs(t, 'chmodSync', (chmod, file, rights) => {
      if (file === side) {
        fs.unlinkSync(side);
        removed = true;
      }
      return chmod(file, rights);
    });
    const reopened = openDatabase(path);
    try {
      assert.equal(removed, true);
      assert.equal(reopened.prepare("SELECT value FROM meta WHERE key = 'start'").get().value, 'first');
      assert.deepEqual(files(path).map(mode), [0o600, 0o600, 0o600]);
    } finally {
      reopened.close();
    }
    assert.deepEqual(fs.readdirSync(dir), ['state.sqlite']);
  });
}

for (const [suffix, code] of [['', 'ENOENT'], ['-wal', 'EPERM'], ['-shm', 'EPERM'], ['-journal', 'EPERM']]) {
  test(`a mode change on state.sqlite${suffix} reports ${code}`, t => {
    const dir = folder(t), path = join(dir, 'state.sqlite');
    if (suffix) fs.writeFileSync(path, 'retained', { mode: 0o600 });
    sharedFile(path + suffix, 'retained');
    if (suffix) assert.equal(mode(path), 0o600);
    mockFs(t, 'chmodSync', (chmod, file, rights) => {
      if (file === path + suffix) throw Object.assign(new Error(file), { code });
      return chmod(file, rights);
    });
    refuse(dir, path, `Cannot set the state database to 0600 (${code}).`);
    assert.equal(mode(path + suffix), 0o644);
    if (suffix) assert.equal(mode(path), 0o600);
  });
}

test('a new directory receives mode 0700 under an owner-restricting umask', t => {
  const dir = join(folder(t), 'new');
  createStore(join(dir, 'state.sqlite'), 0o777);
  assert.equal(mode(dir), 0o700);
});

for (const suffix of ['', '-wal', '-shm', '-journal']) {
  test(`state.sqlite${suffix} must be a regular file`, t => {
    const dir = folder(t), path = join(dir, 'state.sqlite');
    if (suffix) sharedFile(path, 'retained');
    fs.mkdirSync(path + suffix, { mode: 0o700 });
    fs.chmodSync(path + suffix, 0o700);
    assert.throws(() => openDatabase(path), {
      code: 'state_database_permissions',
      message: 'The state database and its side files must be regular files.',
    });
    assert.equal(fs.statSync(path + suffix).isDirectory(), true);
    assert.deepEqual(contents(path + suffix), []);
    if (suffix) {
      assert.equal(fs.readFileSync(path, 'utf8'), 'retained');
      assert.equal(mode(path), 0o644);
    }
  });
}
