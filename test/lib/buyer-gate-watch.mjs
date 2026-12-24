// Preload that logs each buyer run of scripts/ci/sdk-input.mjs and can first remove one archive from the folder it checks, so
// the committed check itself then reads the folder. Loaded with NODE_OPTIONS=--import=file:///.../buyer-gate-watch.mjs?log=<file>&remove=<name>;
// it does nothing in any other process.
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir } from './gate-fixtures.mjs';

const GATE_SUFFIX = path.join(path.sep, 'scripts', 'ci', 'sdk-input.mjs');

function watchThisProcess() {
  const params = new URL(import.meta.url).searchParams;
  const [log, remove] = [params.get('log'), params.get('remove')];
  const [, script, ...argv] = process.argv;
  if (!log || !script || !existsSync(script) || !realpathSync(script).endsWith(GATE_SUFFIX) || argv[1] !== 'buyer') return;
  appendFileSync(log, `${JSON.stringify(argv)}\n`);
  if (remove) rmSync(path.join(argv[argv.indexOf('--candidate-dir') + 1], remove));
}

watchThisProcess();

/** Returns the Node option that loads this preload, which removes the archive `remove` when it is named, and `calls()`, the arguments of each buyer run of the check. */
export function watchGate({ remove } = {}) {
  const log = path.join(makeTempDir('buyer-gate'), 'calls.jsonl');
  const preload = pathToFileURL(fileURLToPath(import.meta.url));
  preload.searchParams.set('log', log);
  if (remove) preload.searchParams.set('remove', remove);
  return { option: `--import=${preload.href}`, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []) };
}
