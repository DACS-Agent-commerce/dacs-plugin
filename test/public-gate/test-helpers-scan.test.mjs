import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createEvalScanner } from '../../scripts/public-gate/rules-eval.mjs';
import { CONFIG_FILE, REPO_ROOT, sha256 } from '../lib/gate-fixtures.mjs';

const CONFIG = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
const HELPERS_DIR = 'http-mcp/test/helpers';

test('test helpers :: "every script under http-mcp/test/helpers is scannable by the public gate eval rule and holds no dynamic evaluation"', async () => {
  const files = readdirSync(path.join(REPO_ROOT, HELPERS_DIR)).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.length > 0);
  const entries = files.map((name, index) => {
    const bytes = readFileSync(path.join(REPO_ROOT, HELPERS_DIR, name));
    return { path: `${HELPERS_DIR}/${name}`, bytes, oid: sha256(bytes).slice(0, 40), kind: 'blob', position: index + 1 };
  });
  const result = await createEvalScanner({ config: CONFIG, limits: CONFIG.limits }).scan(entries);
  assert.deepEqual(result.unscannable.map(({ entry, cause }) => ({ path: entry.path, cause })), []);
  assert.deepEqual(result.findings.map(({ entry, line }) => ({ path: entry.path, line })), []);
});
