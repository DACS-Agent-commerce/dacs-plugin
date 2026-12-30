import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { candidateArchiveName } from '../../scripts/ci/sdk-input.mjs';
import { REPO_ROOT, git, makeTempDir } from './gate-fixtures.mjs';
import { CLIENT, integrityOf, readWorkflow, registryEntry, runJob } from './workflow-fixtures.mjs';

export const CAPABILITY_FIXTURES = 'test/fixtures/import-check-capability';
/** The checker from before tool names could stand at another argument, unchanged from this repository's history. */
export const EARLIER_CHECKER = path.join(REPO_ROOT, 'test', 'fixtures', 'checker-without-argument-positions');
const CHECKER_FILES = ['check-thin-plugin.mjs', 'thin-plugin-scan.mjs'];
const CLIENT_VERSION = '1.0.0';

/** What the job needs of this repository: its scripts, configurations, the committed probe files and the files of the last acceptance step. */
const COMMITTED = [
  'scripts', 'public-gate.config.json', 'import-check.json', 'http-mcp/scripts/candidate-archives.mjs', 'http-mcp/scripts/run-test-files.mjs', 'http-mcp/scripts/thin-plugin.config.json', ...CHECKER_FILES.map((file) => `stdio-mcp/scripts/${file}`),
  CAPABILITY_FIXTURES, 'test/ci/import-check-real-graph.mjs', 'test/lib/real-graph-acceptance.mjs',
];

// Installs and builds offline and records each call as "<folder> <arguments>". A file in the control folder makes one folder's install or the checker suite fail.
const STUB_NPM = `#!/bin/sh
root=$(basename "$PWD")
echo "$root $*" >> "$FIXTURE_CONTROL/npm-calls"
case "$*" in
  "run test:thin-plugin") [ ! -e "$FIXTURE_CONTROL/suite-fails" ] || exit 1 ;;
  "run build") mkdir dist && echo built > dist/server.js ;;
  "ci "*)
    [ ! -e "$FIXTURE_CONTROL/install-fails-$root" ] || exit 3
    mkdir -p node_modules/typescript node_modules/${CLIENT}
    echo "module.exports = require('${path.join(REPO_ROOT, 'node_modules', 'typescript')}');" > node_modules/typescript/index.js
    echo '{"name":"${CLIENT}","version":"${CLIENT_VERSION}"}' > node_modules/${CLIENT}/package.json
    echo 'export const sdk = {};' > node_modules/${CLIENT}/index.js ;;
esac
`;

const manifestAndLock = (root, dependencies = {}) => {
  const manifest = { name: 'fixture', version: '1.0.0', type: 'module', dependencies };
  const entries = Object.entries(dependencies).map(([name, version]) => [`node_modules/${name}`, registryEntry({ name, version, integrity: integrityOf(name) })]);
  return {
    [path.posix.join(root, 'package.json')]: JSON.stringify(manifest),
    [path.posix.join(root, 'package-lock.json')]: JSON.stringify({ lockfileVersion: 3, packages: { '': manifest, ...Object.fromEntries(entries) } }),
  };
};

/** Source that registers every tool of the committed http-mcp configuration in the module it names, each module with a real import of the client. */
function httpSources() {
  const { entries } = JSON.parse(readFileSync(path.join(REPO_ROOT, 'http-mcp', 'scripts', 'thin-plugin.config.json'), 'utf8'));
  const sources = { 'http-mcp/src/app.mjs': 'export const app = true;\n' };
  for (const { modules: [{ file, registration }] } of entries) {
    const call = ['search_agents', 'get_listing'].includes(registration) ? `registerAppTool(server, '${registration}', {}, () => sdk);` : `server.registerTool('${registration}', {}, () => sdk);`;
    sources[`http-mcp/${file}`] = `${sources[`http-mcp/${file}`] ?? `import { sdk } from '${CLIENT}';\n`}${call}\n`;
  }
  return sources;
}

/** The files of both plugins: small sources that the real checker accepts under the committed http-mcp configuration and the committed primitives. */
function pluginFiles() {
  const { primitives } = JSON.parse(readFileSync(path.join(REPO_ROOT, 'stdio-mcp', 'scripts', 'thin-plugin.config.json'), 'utf8'));
  const config = { dependencyRoots: [{ path: '.' }], forbiddenDirs: ['src/dacs/'], entries: [{ name: 'fixture_tool', modules: [{ file: 'src/server.mjs', registration: 'fixture_tool' }] }], primitives };
  return {
    ...manifestAndLock('.'), ...manifestAndLock('http-mcp', { [CLIENT]: CLIENT_VERSION }), ...manifestAndLock('http-mcp/wallet-build'), ...manifestAndLock('stdio-mcp', { [CLIENT]: CLIENT_VERSION }),
    ...httpSources(), 'stdio-mcp/src/server.mjs': `import { sdk } from '${CLIENT}';\nserver.registerTool('fixture_tool', {}, () => sdk);\n`, 'stdio-mcp/scripts/thin-plugin.config.json': JSON.stringify(config),
  };
}

/** The files that add a buyer package to the fixture checkout. */
export const BUYER_FILES = manifestAndLock('stdio-mcp/buyer', { [CLIENT]: CLIENT_VERSION });
/** A forbidden local import in the scan-only module of http-mcp. */
export const PRODUCT_VIOLATION = { 'http-mcp/src/app.mjs': "import './dacs/local.mjs';\nexport const app = true;\n", 'http-mcp/src/dacs/local.mjs': 'export const local = true;\n' };

/** A committed checkout the import-check job can run in. `files` adds or replaces files, `earlierChecker` commits the checker from before the change. */
export function makeFlowCheckout({ files = {}, earlierChecker = false } = {}) {
  const dir = makeTempDir('flow-checkout');
  for (const entry of COMMITTED) cpSync(path.join(REPO_ROOT, entry), path.join(dir, entry), { recursive: true });
  writeFileSync(path.join(dir, 'scripts', 'ci', 'import-check-known-findings.json'), JSON.stringify({ schemaVersion: 2, violations: [], unverifiable: [] }) + '\n');
  if (earlierChecker) for (const file of CHECKER_FILES) cpSync(path.join(EARLIER_CHECKER, file), path.join(dir, 'stdio-mcp', 'scripts', file));
  for (const [file, content] of Object.entries({ ...pluginFiles(), ...files })) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'fixture']);
  return { dir, commit: git(dir, ['rev-parse', 'HEAD']) };
}

/** The archive that every fixture lock pins: its bytes are the package's name. */
export const CLIENT_ARCHIVE = candidateArchiveName({ name: CLIENT, version: CLIENT_VERSION });

/**
 * Runs the committed import-check job in `checkout` with the stub npm. The job's cache restores `archives`, as { file: content }. Each name in `failing` is a folder whose install fails, or
 * `suite` for the checker suite. Returns the run plus `calls`, the recorded npm calls, and `reports`, the two uploaded final reports by plugin folder.
 */
export async function runFlow({ dir, commit }, { failing = [], archives = { [CLIENT_ARCHIVE]: CLIENT }, before, env = {}, github = {} } = {}) {
  const [npm, control, cache] = ['stub-npm', 'control', 'cache'].map((name) => makeTempDir(name));
  for (const [file, content] of Object.entries(archives)) writeFileSync(path.join(cache, file), content);
  writeFileSync(path.join(npm, 'npm'), STUB_NPM);
  chmodSync(path.join(npm, 'npm'), 0o755);
  for (const name of failing) writeFileSync(path.join(control, name === 'suite' ? 'suite-fails' : `install-fails-${name}`), '');
  const run = await runJob(readWorkflow('import-check.yml'), 'import-check', dir, { commit, github, npm, cache, env: { FIXTURE_CONTROL: control, ...env }, before });
  const log = path.join(control, 'npm-calls');
  const reports = Object.fromEntries(Object.entries(run.uploads).map(([name, text]) => [name.replace('import-check-', ''), JSON.parse(text)]));
  return { ...run, calls: existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : [], reports };
}
