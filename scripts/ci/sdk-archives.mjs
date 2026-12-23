import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeRecord } from '../public-gate/redact.mjs';
import { checkSdkInput } from './sdk-input.mjs';
import { checkSdkSource } from './sdk-source.mjs';

/**
 * Prepares the SDK archives that the plugin locks name but the public registry does not hold.
 * Usage: node scripts/ci/sdk-archives.mjs <archive directory> <work directory>
 * An empty archive directory is filled from the pinned SDK commit, once its history holds every commit of sdk-required-commits.json;
 * a filled one (a restored cache) is used as it is. Either way every archive must then match its sha512 in the committed stdio and
 * buyer locks, or this exits with sdk-input's status.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SDK_REPOSITORY = 'https://github.com/DACS-Agent-commerce/dacs-sdk.git';
/** The one place that names the SDK pin and the tools its archives are packed with. A new pin changes this and the locks together. */
const PIN = {
  commit: '6b495b6d7d488cb4a579b96c766c62b9750740bd',
  node: '22.22.2',
  npm: '11.19.0',
  /** Umask while packing: the packed file modes are part of the archive's sha512. */
  packUmask: 0o022,
  builds: ['build', 'host:build', 'generator:build'],
  packs: [['--ignore-scripts'], ['--ignore-scripts', '--workspace', '@kynesyslabs/dacs-client'], ['--ignore-scripts', '--workspace', '@kynesyslabs/dacs-node']],
};

const [archives, work] = process.argv.slice(2).map((directory) => path.resolve(directory));
if (!archives || !work) throw new Error('usage: sdk-archives.mjs <archive directory> <work directory>');

/** Runs one command to its end, or throws. */
function run(command, args, options = {}) {
  const { status, signal, error, stdout } = spawnSync(command, args, { stdio: ['ignore', options.capture ? 'pipe' : 'inherit', 'inherit'], encoding: 'utf8', cwd: options.cwd ?? work, env: options.env ?? process.env });
  if (error || status !== 0) throw new Error(`${command} ${args.join(' ')}: ${error?.message ?? signal ?? `exit ${status}`}`);
  return stdout?.trim();
}

async function buildArchives() {
  if (process.versions.node !== PIN.node) throw new Error(`Node ${PIN.node} packs this pin, not ${process.versions.node}`);
  // npm goes into its own folder: replacing the npm that is running can break it half-way.
  const tools = path.join(work, 'npm-client');
  await mkdir(tools, { recursive: true });
  run('npm', ['install', '--prefix', tools, '--ignore-scripts', '--no-audit', '--no-fund', `npm@${PIN.npm}`]);
  const env = { ...process.env, PATH: `${path.join(tools, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH}` };
  const npmVersion = run('npm', ['--version'], { env, capture: true });
  if (npmVersion !== PIN.npm) throw new Error(`npm ${PIN.npm} packs this pin, not ${npmVersion}`);

  // The checkout and the build get the runner's usual file modes on every machine.
  process.umask(0o022);
  const source = path.join(work, 'sdk-source');
  await mkdir(source);
  run('git', ['init', '-q'], { cwd: source });
  // Full history: a shallow clone cannot show which commits the pin holds.
  run('git', ['fetch', SDK_REPOSITORY, PIN.commit], { cwd: source });
  run('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], { cwd: source });
  const fetched = run('git', ['rev-parse', 'HEAD'], { cwd: source, capture: true });
  if (fetched !== PIN.commit) throw new Error(`fetched ${fetched}, not the pinned SDK commit`);
  const { dacsSdkSourceCommit } = JSON.parse(await readFile(path.join(REPO_ROOT, 'http-mcp', 'package-lock.json'), 'utf8'));
  const required = JSON.parse(await readFile(path.join(REPO_ROOT, 'scripts', 'ci', 'sdk-required-commits.json'), 'utf8'));
  checkSdkSource({ source, commit: PIN.commit, lockCommit: dacsSdkSourceCommit, required });

  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: source, env });
  for (const script of PIN.builds) run('npm', ['run', script], { cwd: source, env });
  process.umask(PIN.packUmask);
  for (const args of PIN.packs) run('npm', ['pack', '--json', '--pack-destination', archives, ...args], { cwd: source, env, capture: true });
  process.umask(0o022);

  // The published wallet SDK is checked against the lock like the others.
  const lock = JSON.parse(await readFile(path.join(REPO_ROOT, 'stdio-mcp', 'package-lock.json'), 'utf8'));
  run('npm', ['pack', `@kynesyslabs/demosdk@${lock.packages['node_modules/@kynesyslabs/demosdk'].version}`, '--ignore-scripts', '--silent', '--pack-destination', archives], { env });
}

await mkdir(archives, { recursive: true });
await mkdir(work, { recursive: true });
const restored = (await readdir(archives)).length > 0;
if (!restored) await buildArchives();
const { exitCode, report } = await checkSdkInput({ prepare: 'buyer', candidateDir: archives });
// A restored cache is never packed again here, so a rerun alone cannot repair a wrong one.
const next = restored && exitCode !== 0 ? { next: 'delete the stdio-sdk-archives cache entry, then run this job again' } : {};
await writeRecord(`${JSON.stringify({ archives: restored ? 'restored' : 'built', ...next, ...report }, null, 2)}\n`, 'sdk-input.stdout');
process.exitCode = exitCode;
