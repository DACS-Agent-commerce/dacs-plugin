import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dealOf, discover, readShard } from '../../http-mcp/scripts/run-test-files.mjs';

/**
 * Prepares the public dacs-sdk for the web tests that start its real seller command.
 * Usage: node scripts/ci/seller-sdk.mjs <new directory> [<index> <count>]
 * The directory gets the source at the commit that http-mcp/package-lock.json names, installed and built. Of all
 * install scripts only the one of better-sqlite3 runs: the seller keeps its records with that native module.
 * With a shard, this happens only when that shard of the web tests runs the file; another shard does nothing.
 */
const HTTP_MCP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'http-mcp');
const SDK_REPOSITORY = 'https://github.com/DACS-Agent-commerce/dacs-sdk.git';
const SELLER_TESTS = 'test/start-to-delivery-seller.test.mjs';

const [directory, index, count] = process.argv.slice(2);
if (!directory) throw new Error('usage: seller-sdk.mjs <new directory> [<index> <count>]');
const files = discover(HTTP_MCP, 'test', true);
if (!files.includes(SELLER_TESTS)) throw new Error('the tests with the real seller are missing');
if (!index || dealOf(files, readShard(`${index}/${count}`)).includes(SELLER_TESTS)) {
  const source = path.resolve(directory);
  const { dacsSdkSourceCommit: commit } = JSON.parse(readFileSync(path.join(HTTP_MCP, 'package-lock.json'), 'utf8'));
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('the lockfile names no full SDK commit');
  const run = (command, ...args) => {
    const { status, signal, error } = spawnSync(command, args, { cwd: source, stdio: ['ignore', 'inherit', 'inherit'] });
    if (error || status !== 0) throw new Error(`${command} ${args[0]}: ${error?.message ?? signal ?? `exit ${status}`}`);
  };
  process.umask(0o022);
  mkdirSync(source);
  run('git', 'init', '-q');
  run('git', 'fetch', '-q', '--depth', '1', SDK_REPOSITORY, commit);
  run('git', 'checkout', '-q', '--detach', commit);
  run('npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund');
  run('npm', 'rebuild', 'better-sqlite3');
  for (const script of ['build', 'host:build']) run('npm', 'run', script);
}
