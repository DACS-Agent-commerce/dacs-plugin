// The real start file over a data folder of another store version: one line on stderr, status 2, and the folder stays as it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { openDatabase } from '../src/store/database.mjs';
import { spawnBin } from './helpers/enabled-https-node.mjs';

const BIN = fileURLToPath(new URL('../bin/dacs-chatgpt-plugin.mjs', import.meta.url));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/purchase-store.json', import.meta.url), 'utf8'));
const contents = dir => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name)).toString('base64')]);

for (const [name, version, held] of [['an earlier version', '4', 'It holds 2 unfinished purchases: '], ['a later version', '6', 'This version cannot read its purchases, so treat it as holding an unfinished one.']]) {
  test(`the start over a file of ${name} prints one line and ends with status 2`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'older-start-')), dataDir = join(dir, 'data'), path = join(dataDir, 'dacs-chatgpt.sqlite');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(dataDir, { mode: 0o700 });
    writeFileSync(path, inflateSync(Buffer.from(fixture.deflate.join(''), 'base64')), { mode: 0o600 });
    const db = new DatabaseSync(path);
    db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(version);
    db.close();
    const before = contents(dataDir);
    let refusal;
    assert.throws(() => openDatabase(path), error => { refusal = error; return error.code === 'unsupported_state_schema_version'; });
    assert.ok(refusal.message.includes(held), refusal.message);
    assert.equal(refusal.message.includes('\n'), false);

    const { child, lines, closed } = spawnBin({ binPath: BIN, env: { PATH: process.env.PATH, DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: '0',
      DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', NODE_NO_WARNINGS: '1' } });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    assert.deepEqual(await closed, [2, null], lines.join('\n'));
    assert.deepEqual(lines, ['startup error: ' + refusal.message]);
    assert.deepEqual(contents(dataDir), before);
  });
}
