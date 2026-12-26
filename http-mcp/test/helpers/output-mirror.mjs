// Reuse the isolated tree within one test file. Each check starts a fresh process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const parser = realpathSync(createRequire(import.meta.url).resolve('typescript'));

const inventory = 'the inventory lists every retained surface that can carry outside text and fails when a surface is added without a row';
async function copyTree(from, to) {
  await mkdir(to);
  const entries = (await readdir(from, { withFileTypes: true })).filter(item => item.name !== 'node_modules');
  const batch = 16;
  for (let i = 0; i < entries.length; i += batch) {
    await Promise.all(entries.slice(i, i + batch).map(item => {
      const copy = item.isDirectory() ? copyTree : copyFile;
      return copy(join(from, item.name), join(to, item.name));
    }));
  }
}

/** Copy the plugin and link only its installed dependencies. Reject ambiguous edits before spawning. */
export async function mirrorSource({ edits }) {
  const dir = await mkdtemp(join(tmpdir(), 'output-'));
  const cwd = join(dir, 'http-mcp');
  const dispose = () => rm(dir, { recursive: true, force: true });
  try {
    await copyTree(root, cwd);
    await symlink(join(root, 'node_modules'), join(cwd, 'node_modules'));
    for (const { file, find, replace } of edits) {
      const path = join(cwd, file), original = await readFile(path, 'utf8');
      if (original.split(find).length !== 2) throw new Error('mirror_edit_not_unique');
      await writeFile(path, original.replace(find, () => replace));
    }
    const env = { ...process.env, OUTPUT_INVENTORY_CHILD: '1', INVENTORY_PARSER: parser };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_PATH;
    const launch = () => new Promise((resolve, reject) => {
      execFile(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=tap', '--test-name-pattern=^' + inventory + '$',
        'test/untrusted-output-inventory.test.mjs'], { cwd, timeout: 120000,
        env }, (error, stdout, stderr) => {
        if (error && (error.signal || error.code !== 1)) reject(error);
        else resolve({ code: error?.code ?? 0, output: stdout + stderr });
      });
    });
    // Each run loads its own modules. Restore the exact input files before the next case.
    async function runInventory(changes = []) {
      const originals = new Map();
      try {
        for (const { file, find, replace } of changes) {
          const path = join(cwd, file), original = await readFile(path, 'utf8');
          if (original.split(find).length !== 2) throw new Error('mirror_edit_not_unique');
          if (!originals.has(path)) originals.set(path, original);
          await writeFile(path, original.replace(find, () => replace));
        }
        return await launch();
      } finally {
        for (const [path, original] of originals) await writeFile(path, original);
      }
    }
    return { runInventory, dispose };
  } catch (error) { await dispose(); throw error; }
}

let mirror;
test.after(async () => { await mirror?.dispose(); });
/** Check the clean inventory or the named diagnostic after the supplied edits. */
export async function checkMirror(edits, diagnostic) {
  mirror ??= await mirrorSource({ edits: [] });
  const { code, output } = await mirror.runInventory(edits);
  if (!diagnostic) {
    assert.equal(code, 0, output);
    assert.ok(output.includes('ok 1 - ' + inventory), output);
    return;
  }
  assert.equal(code, 1, output);
  assert.ok(output.split('\n').some(line => line.includes('error:') && line.includes(diagnostic)), output);
}
