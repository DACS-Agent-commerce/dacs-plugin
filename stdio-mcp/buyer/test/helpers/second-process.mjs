// Runs a test of a test file in a second process of the same file. The purchase switch is read once in a process, so a row that needs both of its
// states runs each in a process of its own.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const LIMIT_MS = 300_000;

/** Runs the test that calls this once more, alone, with `settings` in the environment. It has to pass there, as the only one. The process ends with the test. */
export async function runInSecondProcess(t, file, settings) {
  const env = { ...process.env, ...settings }, title = t.name;
  delete env.NODE_TEST_CONTEXT;
  const pattern = `^${title.replaceAll(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--test-reporter=tap', '--test-name-pattern', pattern, fileURLToPath(file)],
    { env, signal: t.signal, timeout: LIMIT_MS, maxBuffer: 64 * 1024 * 1024 }).catch(error => assert.fail(`${error.message}\n${error.stdout}\n${error.stderr}`));
  assert.deepEqual([...stdout.matchAll(/^(ok|not ok) \d+ - (.*)$/gm)].map(([, state, name]) => [state, name]), [['ok', title]], stdout);
  for (const line of ['fail 0', 'skipped 0', 'todo 0', 'cancelled 0']) assert.match(stdout, new RegExp(`^# ${line}$`, 'm'));
}
