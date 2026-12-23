import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseFlags } from '../lib/choice.mjs';
import { runBounded } from '../lib/run-bounded.mjs';
import { GateInputError } from '../public-gate/objects.mjs';
import { writeDiagnostic, writeImportCheckFile } from '../public-gate/redact.mjs';
import { readCheckerReport } from './checker-report.mjs';

/** SHA-256 of the committed fixture manifest, which holds the SHA-256 of every probe file and the checker configuration. */
const MANIFEST_SHA256 = '9783ab54140a619a273c9d34e102c66960f0703855cba1e0b72643f65171665d';
const FLAGS = ['--http-root', '--stdio-root', '--fixtures'];
const [TOOL, APP, FORBIDDEN_APP, BLOCKED] = ['src/tool.mjs', 'src/app.mjs', 'src/app-forbidden.mjs', 'src/dacs/blocked.mjs'];

const ensure = (valid, cause) => { if (!valid) throw new GateInputError(cause); };
/** Returns what `read` returns; any error in it becomes `cause`. */
const readOr = (cause, read) => { try { return read(); } catch { throw new GateInputError(cause); } };
const hashOf = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Fills `root` with the probe files, whose copies must have the recorded hashes, and http-mcp's manifest, lock and real installation. Returns the manifest. */
function copyInputs(root, httpRoot, fixtures) {
  const manifest = path.join(fixtures, 'manifest.json');
  ensure(hashOf(manifest) === MANIFEST_SHA256, 'import-check-input');
  const probe = JSON.parse(readFileSync(manifest, 'utf8'));
  for (const [file, sha256] of Object.entries(probe.files)) {
    cpSync(path.join(fixtures, file), path.join(root, file));
    ensure(hashOf(path.join(root, file)) === sha256, 'import-check-input');
  }
  ensure(lstatSync(path.join(httpRoot, 'http-mcp', 'node_modules')).isDirectory(), 'import-check-input');
  for (const name of ['package.json', 'package-lock.json', 'node_modules']) cpSync(path.join(httpRoot, 'http-mcp', name), path.join(root, name), { recursive: true, verbatimSymlinks: true });
  return probe;
}

/** Runs the prepared checker on two copies of the probe: without the forbidden import it must pass and find both tools, with it the import must be a violation. */
async function probeChecker(argv, dir) {
  const flags = parseFlags(argv, FLAGS);
  const [httpRoot, stdioRoot, fixtures] = FLAGS.map((flag) => flags[flag] ?? '');
  ensure(path.isAbsolute(httpRoot) && path.isAbsolute(stdioRoot) && fixtures, 'import-check-input');
  const [root, config] = [path.join(dir, 'http-mcp'), path.join(dir, 'config.json')];
  const probe = readOr('import-check-input', () => copyInputs(root, httpRoot, fixtures));
  const primitives = readOr('config-invalid', () => JSON.parse(readFileSync(path.join(stdioRoot, 'scripts', 'thin-plugin.config.json'), 'utf8')).primitives);
  ensure(Array.isArray(primitives) && primitives.length, 'config-invalid');
  writeImportCheckFile({ route: 'import-check.config-file', file: config, value: JSON.stringify({ ...probe.config, primitives }) });
  const args = [path.join(stdioRoot, 'scripts', 'check-thin-plugin.mjs'), '--root', root, '--config', config];
  const check = async () => readCheckerReport(await runBounded({ command: process.execPath, args, cwd: root, env: {}, maxOutputBytes: 4 * 1024 * 1024, deadlineMs: 120_000 }));

  const allowed = await check();
  ensure(allowed.status === 'pass', allowed.cause);
  const tools = allowed.report.entries.map(({ name, modules, reachesClient }) => [name, modules.join(), reachesClient].join(' ')).sort();
  ensure(tools.join() === `probe_app ${TOOL} true,probe_plain ${TOOL} true` && [TOOL, APP].every((file) => allowed.report.modules.includes(file)), 'checker-unverifiable');

  cpSync(path.join(root, FORBIDDEN_APP), path.join(root, APP));
  const { status, report } = await check();
  ensure(status === 'fail' && report.modules.includes(APP) && report.violations.some(({ rule, file }) => rule === 'local-dacs-module' && file === BLOCKED), 'checker-unverifiable');
}

const dir = mkdtempSync(path.join(tmpdir(), 'import-check-capability-'));
try {
  await probeChecker(process.argv.slice(2), dir);
} catch (error) {
  process.exitCode = error.cause === 'checker-suite-failed' ? 1 : 2;
  await writeDiagnostic(error.cause, 'import-check.stderr');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
