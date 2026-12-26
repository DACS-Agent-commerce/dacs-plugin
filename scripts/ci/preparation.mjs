import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readFile, readdir, readlink, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isolatedNpmEnv } from '../../http-mcp/scripts/candidate-archives.mjs';
import { runBounded } from '../lib/run-bounded.mjs';
import { loadConfig } from '../public-gate/gate.mjs';
import { decodeUtf8Strict, FULL_OBJECT_ID, GateInputError, readCommitObjects } from '../public-gate/objects.mjs';
import { MAX_ARCHIVE_BYTES, candidateArchiveName, checkSdkInput, neededSdkArchiveRecords } from './sdk-input.mjs';

const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const INVENTORY_FILE = path.join(SCRIPT_DIRECTORY, '..', '..', 'import-check.json');
const POLICY_ROOTS_FILE = path.join(SCRIPT_DIRECTORY, 'dependency-roots.json');
const PLUGINS = ['http-mcp', 'stdio'];
const MODES = ['published', 'candidate'];
const FILE_MODES = ['100644', '100755'];
const DIGEST_PREFIX = 'dacs-import-source-v1\n';
const SHA256_HEX = /^[0-9a-f]{64}$/;
const METADATA_KEYS = 'afterSha256,beforeSha256,path';
const SDK_INPUT_UNAVAILABLE = 2;
const SEED_DEADLINE_MS = 120_000;
const NPM_TIMEOUT_MS = 300_000;
const MAX_INSTALLED_FILE_BYTES = 256 * 1024 * 1024;
const INSTALL_ARGS = ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'];
const DIST = 'stdio-mcp/dist';
// The build copies the files of DIST that the buyer imports into this folder.
const STAGED_DIST = 'stdio-mcp/buyer/dist';
const CHECKER = 'stdio-mcp/scripts/check-thin-plugin.mjs';
const NPM_OUTPUT_BYTES = 1024 * 1024;

/** A refusal with a stable `cause`; `detail` (exitCode, rootCause, report) stays on the error for private diagnosis. */
class PreparationError extends GateInputError {
  constructor(cause, message, detail = {}) {
    super(cause, message);
    this.name = 'PreparationError';
    Object.assign(this, detail);
  }
}

const mismatch = (message) => new PreparationError('preparation-mismatch', message);
const sdkUnavailable = (rootCause, message = rootCause) => new PreparationError('sdk-input-unavailable', message, { exitCode: SDK_INPUT_UNAVAILABLE, rootCause });
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasExactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).sort().join() === keys;
const sameList = (value, expected) => Array.isArray(value) && value.length === expected.length && value.every((item, index) => item === expected[index]);
const byPathBytes = (first, second) => Buffer.compare(Buffer.from(first), Buffer.from(second));
const sortedByPath = (items, key = (item) => item.path) => [...items].sort((first, second) => byPathBytes(key(first), key(second)));
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isSha256 = (value) => typeof value === 'string' && SHA256_HEX.test(value);
const sourcePath = (root, file) => path.join(root, ...file.split('/'));
const isDirectory = (directory) => stat(directory).then((found) => found.isDirectory(), () => false);
const isRelativePath = (value) => typeof value === 'string' && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\'));
const rowOf = (file, mode, bytes) => ({ path: file, mode, size: bytes.length, sha256: sha256Hex(bytes) });
const rowsOfTarget = ({ files }) => sortedByPath(files.map(({ path: file, mode, bytes }) => rowOf(file, mode, bytes)));
const sameRow = (first, second) => first.mode === second.mode && first.size === second.size && first.sha256 === second.sha256;

/** Reads the plugin inventory and checks it against its schema and the SDK policy's needed roots. Throws inventory-malformed. */
async function readInventory() {
  const malformed = new PreparationError('inventory-malformed', 'import-check.json is not the expected inventory');
  let inventory;
  let policy;
  try {
    [inventory, policy] = await Promise.all([INVENTORY_FILE, POLICY_ROOTS_FILE].map(async (file) => JSON.parse(await readFile(file, 'utf8'))));
  } catch {
    throw malformed;
  }
  const neededBy = (prepares) => policy.roots.filter((root) => prepares.some((prepare) => root.prepare.includes(prepare))).map((root) => root.path);
  const validBuyer = (buyer) => hasExactKeys(buyer, 'installRoot,sdkPolicyPrepare,sdkPolicyRoots,whenPresent') && buyer.whenPresent === buyer.installRoot
    && sameList(buyer.sdkPolicyRoots, neededBy([buyer.sdkPolicyPrepare])) && buyer.sdkPolicyRoots.includes(buyer.installRoot);
  const validEntry = (plugin, entry) => hasExactKeys(entry, plugin === 'stdio' ? 'installRoots,optionalBuyer,sdkPolicyPrepares,sdkPolicyRoots' : 'installRoots,sdkPolicyPrepares,sdkPolicyRoots')
    && Array.isArray(entry.sdkPolicyPrepares) && sameList(entry.sdkPolicyRoots, neededBy(entry.sdkPolicyPrepares))
    && Array.isArray(entry.installRoots) && entry.installRoots.every((root) => entry.sdkPolicyRoots.includes(root)) && (plugin !== 'stdio' || validBuyer(entry.optionalBuyer));
  const valid = hasExactKeys(inventory, 'plugins,schemaVersion') && inventory.schemaVersion === 1 && hasExactKeys(inventory.plugins, 'http-mcp,stdio')
    && PLUGINS.every((plugin) => validEntry(plugin, inventory.plugins[plugin]));
  if (!valid) throw malformed;
  return inventory.plugins;
}

/** The policy preparations to check and the roots to install for `entry`; the optional buyer counts only when its directory exists in `sourceRoot`. */
async function resolveEntry(entry, sourceRoot) {
  const buyer = entry.optionalBuyer;
  const present = buyer !== undefined && await isDirectory(path.join(sourceRoot, buyer.whenPresent));
  return {
    prepares: [...entry.sdkPolicyPrepares, ...(present ? [buyer.sdkPolicyPrepare] : [])],
    installRoots: [...entry.installRoots, ...(present ? [buyer.installRoot] : [])],
  };
}

/** Creates the run directory exclusively and privately. Throws run-directory-refused when it exists, lies inside the checkout or a `.git` directory, or its parent is missing. */
async function createRunDirectory(runDir, repo) {
  const resolved = path.resolve(runDir);
  const refused = (why) => new PreparationError('run-directory-refused', `the run directory ${why}`);
  const parent = await realpath(path.dirname(resolved)).catch(() => null);
  if (parent === null) throw refused('has no parent directory');
  const fromCheckout = path.relative(await realpath(repo), path.join(parent, path.basename(resolved)));
  const outside = fromCheckout === '..' || fromCheckout.startsWith(`..${path.sep}`) || path.isAbsolute(fromCheckout);
  if (!outside || resolved.split(path.sep).includes('.git')) throw refused('lies inside the checkout or a git directory');
  await mkdir(resolved, { mode: 0o700 }).catch((error) => { throw refused(`cannot be created (${error.code})`); });
  return resolved;
}

/** Validates the metadata-change list and returns it sorted by path bytes. Throws preparation-mismatch for a malformed, repeated or dist item. */
export function checkMetadataChanges(changes) {
  if (!Array.isArray(changes)) throw mismatch('metadata changes must be an array');
  const paths = new Set();
  for (const change of changes) {
    const fine = hasExactKeys(change, METADATA_KEYS) && isRelativePath(change.path) && !change.path.split('/').includes('dist')
      && isSha256(change.beforeSha256) && isSha256(change.afterSha256) && change.beforeSha256 !== change.afterSha256 && !paths.has(change.path);
    if (!fine) throw mismatch('a metadata change is malformed, repeated, equal before and after, or under dist');
    paths.add(change.path);
  }
  return sortedByPath(changes).map(({ path: file, beforeSha256, afterSha256 }) => ({ path: file, beforeSha256, afterSha256 }));
}

/** Reads the target commit from Git objects. Returns { commit, tree, files: [{ path, mode, bytes }] }. Throws source-tree-refused for an entry that is not a regular file, or an unsafe or ambiguous path. */
async function readTarget({ repo, targetCommit, limits, signal }) {
  const { commit, tree, entries } = await readCommitObjects({ repo, commit: targetCommit, limits, signal });
  const unusable = entries.some((entry) => entry.problem || !FILE_MODES.includes(entry.mode) || !isRelativePath(entry.path));
  if (unusable || new Set(entries.map((entry) => entry.path.normalize('NFC'))).size !== entries.length) {
    throw new PreparationError('source-tree-refused', 'the target tree holds an entry that is not a regular file, or an unsafe or ambiguous path');
  }
  return { commit, tree, files: entries.map(({ path: file, mode, bytes }) => ({ path: file, mode, bytes })) };
}

/** Reads one regular file without following a link. Throws preparation-mismatch for a link or special file, and a limit error for a file over the blob limit. */
async function readFileRow(root, file, limits) {
  const handle = await open(sourcePath(root, file), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw mismatch(`${file} is not a regular file`);
    if (info.size > limits.maxBlobBytes) throw new GateInputError('limit:maxBlobBytes', `${file} is over ${limits.maxBlobBytes} bytes`);
    return rowOf(file, info.mode & 0o100 ? '100755' : '100644', await handle.readFile());
  } finally {
    await handle.close();
  }
}

/** Walks `root` without following links and returns its regular files as rows { path, mode, size, sha256 } sorted by path bytes. Directories in `skip` are not entered. */
async function readRows(root, { skip = new Set(), rejectDist = false, limits }) {
  if ((await lstat(root)).isSymbolicLink()) throw mismatch('the preparation root is a link');
  const rows = [];
  let directoryBytes = 0;
  let totalBytes = 0;
  const visit = async (relative) => {
    for (const rawName of await readdir(path.join(root, relative), { encoding: 'buffer' })) {
      const name = decodeUtf8Strict(rawName);
      if (name === null) throw mismatch('a preparation path is not valid UTF-8');
      const file = relative === '' ? name : `${relative}/${name}`;
      const info = await lstat(sourcePath(root, file));
      if (info.isDirectory()) {
        if (skip.has(file)) continue;
        // Git lists files only. Each directory name and slash fits inside at least one listed path, except for empty directories.
        directoryBytes += rawName.length + 1;
        if (directoryBytes > limits.maxListingBytes) throw new GateInputError('limit:maxListingBytes', 'directory names exceed the listing byte limit');
        await visit(file);
      } else if (info.isFile()) {
        if (rejectDist && relative.split('/').includes('dist')) throw mismatch(`${file} is under dist`);
        if (rows.length >= limits.maxTreeObjects) throw new GateInputError('limit:maxTreeObjects', `the tree holds more than ${limits.maxTreeObjects} files`);
        rows.push(await readFileRow(root, file, limits));
        totalBytes += rows.at(-1).size;
        if (totalBytes > limits.maxTotalBlobBytes) throw new GateInputError('limit:maxTotalBlobBytes', `the files hold more than ${limits.maxTotalBlobBytes} bytes`);
      } else {
        throw mismatch(`${file} is a link or special file`);
      }
    }
  };
  await visit('');
  return sortedByPath(rows);
}

/** Throws preparation-mismatch unless `external` equals `target` row for row, the listed metadata changes being the only differences. */
function requireSameSource(target, external, changes) {
  const found = new Map(external.map((row) => [row.path, row]));
  const listed = new Map(changes.map((change) => [change.path, change]));
  const agrees = (row) => {
    const other = found.get(row.path);
    const change = listed.get(row.path);
    if (other === undefined || other.mode !== row.mode) return false;
    return change ? row.sha256 === change.beforeSha256 && other.sha256 === change.afterSha256 : sameRow(other, row);
  };
  if (target.length !== external.length || !target.every(agrees) || changes.some((change) => !target.some((row) => row.path === change.path))) {
    throw mismatch('the preparation differs from the target beyond the listed metadata changes');
  }
}

/** Throws preparation-mismatch unless the written source holds exactly the verified rows. */
async function requireSource(sourceRoot, expected, limits) {
  const actual = await readRows(sourceRoot, { limits });
  if (actual.length !== expected.length || actual.some((row, index) => row.path !== expected[index].path || !sameRow(row, expected[index]))) {
    throw mismatch('the written source differs from the verified bytes');
  }
}

/** Creates `sourceRoot` and writes every row into it: from the target's bytes in published mode, copied from `preparation` in candidate mode. */
async function writeSource({ sourceRoot, rows, files, preparation }) {
  await mkdir(sourceRoot, { mode: 0o700 });
  const bytesOf = new Map(files.map((file) => [file.path, file.bytes]));
  for (const { path: file, mode } of rows) {
    const destination = sourcePath(sourceRoot, file);
    await mkdir(path.dirname(destination), { recursive: true });
    if (preparation === undefined) await writeFile(destination, bytesOf.get(file), { flag: 'wx' });
    else await copyFile(sourcePath(preparation, file), destination, constants.COPYFILE_EXCL);
    await chmod(destination, mode === '100755' ? 0o755 : 0o644);
  }
}

/** Maps a failed SDK input check to its typed error, keeping the check's exit code, the failing root's cause and the report. */
function sdkInputError(exitCode, report) {
  const refused = exitCode === 1;
  const failing = report.roots.find(({ state }) => state === (refused ? 'refused' : 'unverifiable')) ?? report.roots.find(({ state }) => state === 'legacy-unavailable');
  return new PreparationError(refused ? 'sdk-input-refused' : 'sdk-input-unavailable', `the SDK input check exited ${exitCode}`, { exitCode, rootCause: failing?.cause, report });
}

/** Runs the SDK input check for each preparation on the written source. Returns the registry SDK records candidate mode must supply archives for. Throws the typed SDK input error. */
async function checkSdkPolicy({ sourceRoot, prepares, candidateDir }) {
  const records = [];
  for (const prepare of prepares) {
    const { exitCode, report } = await checkSdkInput({ prepare, repo: sourceRoot, candidateDir });
    if (exitCode !== 0) throw sdkInputError(exitCode, report);
    if (candidateDir !== undefined) records.push(...await neededSdkArchiveRecords({ prepare, repo: sourceRoot }));
  }
  return records;
}

/** Copies `source` into `staged` and returns its sha512 as SRI and hex. Throws a limit error for a file over the archive cap and sdk-input-unavailable when it is not a regular file. */
async function stageArchive(source, staged) {
  const found = await lstat(source).catch(() => null);
  if (!found?.isFile()) throw sdkUnavailable('candidate-archive-missing');
  if (found.size > MAX_ARCHIVE_BYTES) throw new GateInputError('limit:maxArchiveBytes', `an archive is over ${MAX_ARCHIVE_BYTES} bytes`);
  await copyFile(source, staged, constants.COPYFILE_EXCL);
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(staged)) hash.update(chunk);
  const digest = hash.digest();
  return { integrity: `sha512-${digest.toString('base64')}`, archiveSha512: digest.toString('hex') };
}

function distinctArchives(records) {
  const distinct = new Map();
  for (const record of records) {
    const name = candidateArchiveName(record);
    if (distinct.has(name) && !isDeepStrictEqual(distinct.get(name), record)) throw mismatch(`two SDK records disagree about ${name}`);
    distinct.set(name, record);
  }
  return distinct;
}

/** Stages each distinct needed archive in the run directory, re-checks it against its lock pin and seeds the isolated npm cache from the staged copy. Returns the archive records. */
async function stageAndSeedArchives({ records, candidateDir, runDir, workDir, signal }) {
  const distinct = distinctArchives(records);
  const stagingDir = path.join(runDir, 'archives');
  await mkdir(stagingDir, { mode: 0o700 });
  const archives = [];
  for (const [file, { name, version, integrity }] of distinct) {
    const staged = await stageArchive(path.join(candidateDir, file), path.join(stagingDir, file));
    if (staged.integrity !== integrity) throw sdkUnavailable('candidate-archive-sha512-mismatch');
    archives.push({ name, version, integrity, archiveSha512: staged.archiveSha512 });
  }
  const env = isolatedNpmEnv(workDir);
  for (const name of distinct.keys()) {
    const result = await runBounded({ command: 'npm', args: ['cache', 'add', path.join(stagingDir, name)], cwd: workDir, env, maxOutputBytes: NPM_OUTPUT_BYTES, deadlineMs: SEED_DEADLINE_MS, signal });
    if (result.status !== 0) throw new PreparationError('cache-seed-failed', `npm cache add exited ${result.status ?? result.signal}`);
  }
  return archives;
}

/**
 * Proves the external preparation equals the target except for the listed metadata changes, with `node_modules` skipped at the
 * plugin's install roots only. Returns the preparation's verified rows, the candidate preparation record and its resolved directory.
 * Throws preparation-mismatch, including when a claimed record differs from the record built from the verified bytes.
 */
async function verifyExternalPreparation({ externalPreparation, entry, target, changes, limits }) {
  const record = { target: { commit: target.commit, tree: target.tree }, metadataChanges: changes };
  if (externalPreparation.record !== undefined && !isDeepStrictEqual(externalPreparation.record, record)) throw mismatch('the claimed preparation record differs from the verified one');
  const installed = [...entry.installRoots, entry.optionalBuyer?.installRoot].filter((root) => root !== undefined);
  const preparation = path.resolve(externalPreparation.directory);
  const skip = new Set(installed.map((root) => (root === '.' ? 'node_modules' : `${root}/node_modules`)));
  const rows = await readRows(preparation, { skip, rejectDist: true, limits });
  requireSameSource(rowsOfTarget(target), rows, changes);
  return { rows, record, preparation };
}

/** SHA-256 over the digest prefix and the compact JSON of the sorted [path, mode, size, sha256] rows. */
const filesDigestOf = (rows) => sha256Hex(`${DIGEST_PREFIX}${JSON.stringify(rows.map(({ path: file, mode, size, sha256 }) => [file, mode, size, sha256]))}`);

/** Checks the candidate-mode inputs that must exist before anything is created. Throws bad-preparation-request or sdk-input-unavailable (candidate-archive-missing). */
async function requireCandidateInputs(externalPreparation, candidateDir) {
  if (typeof externalPreparation?.directory !== 'string') throw new PreparationError('bad-preparation-request', 'candidate mode needs an external preparation directory');
  if (typeof candidateDir !== 'string' || !await isDirectory(candidateDir)) throw sdkUnavailable('candidate-archive-missing', 'candidate mode needs a candidate archive directory');
}

function sourceRecord(rows, metadataChanges, candidate) {
  return { filesDigest: filesDigestOf(rows), metadataChanges, materializedFrom: candidate ? 'external-preparation' : 'git-objects' };
}

function checkRequest(plugin, mode, metadataChanges) {
  if (!PLUGINS.includes(plugin) || !MODES.includes(mode) || (mode === 'published' && metadataChanges.length > 0)) {
    throw new PreparationError('bad-preparation-request', 'plugin must be http-mcp or stdio, mode published or candidate, and metadata changes belong to candidate mode');
  }
}

/**
 * Binds the bytes to check to the target commit in a new run directory. `plugin` is `http-mcp` or `stdio`. In `published` mode the
 * target's blobs are written from Git objects. In `candidate` mode `externalPreparation.directory` must equal the target except for
 * the listed `metadataChanges` ({ path, beforeSha256, afterSha256 }) and its archives are checked against the lock pins in
 * `candidateDir`, staged and loaded into an isolated npm cache; `externalPreparation.record` may claim the preparation record,
 * which must equal the verified one. `runDir` must not exist, and must lie outside `repo` and any `.git` directory.
 * Returns { runDir, sourceRoot, binding } where binding is { target, plugin, mode, source: { filesDigest, metadataChanges,
 * materializedFrom }, candidatePreparation, archives, installRoots, cacheDir }; it is not a complete preparation record.
 * Throws a GateInputError whose `cause` is preparation-mismatch, source-tree-refused, run-directory-refused, bad-preparation-request,
 * inventory-malformed, sdk-input-refused or sdk-input-unavailable (with `exitCode`, `rootCause` and `report`), cache-seed-failed, a
 * limit or the object reader's, or run-bounded's (subprocess-timeout, subprocess-output-limit, subprocess-spawn-failed, interrupted).
 */
export async function bindImportSource({ repo, targetCommit, plugin, mode, externalPreparation, metadataChanges = [], candidateDir, runDir, signal }) {
  checkRequest(plugin, mode, metadataChanges);
  const candidate = mode === 'candidate';
  if (candidate) await requireCandidateInputs(externalPreparation, candidateDir);
  const changes = candidate ? checkMetadataChanges(metadataChanges) : [];
  const entry = (await readInventory())[plugin];
  const limits = loadConfig().limits;
  const target = await readTarget({ repo, targetCommit, limits, signal });
  const run = await createRunDirectory(runDir, repo);
  const { rows, record, preparation } = candidate
    ? await verifyExternalPreparation({ externalPreparation, entry, target, changes, limits })
    : { rows: rowsOfTarget(target), record: null };

  const sourceRoot = path.join(run, 'source');
  await writeSource({ sourceRoot, rows, files: target.files, preparation });
  await requireSource(sourceRoot, rows, limits);
  const { prepares, installRoots } = await resolveEntry(entry, sourceRoot);
  const records = await checkSdkPolicy({ sourceRoot, prepares, candidateDir: candidate ? candidateDir : undefined });
  const workDir = path.join(run, 'npm');
  const cacheDir = path.join(workDir, 'npm-cache');
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const archives = candidate ? await stageAndSeedArchives({ records, candidateDir, runDir: run, workDir, signal }) : [];
  await requireSource(sourceRoot, rows, limits);
  return {
    runDir: run,
    sourceRoot,
    binding: {
      target: { commit: target.commit, tree: target.tree },
      plugin,
      mode,
      source: sourceRecord(rows, changes, candidate),
      candidatePreparation: record,
      archives,
      installRoots,
      cacheDir,
    },
  };
}

const installationMismatch = (message) => new PreparationError('installation-mismatch', message);
const encodedDigest = (kind, rows) => sha256Hex(`dacs-import-${kind}-v1\n${JSON.stringify(rows)}`);
const modulesAt = (root) => path.posix.join(root, 'node_modules');
const exists = (file) => lstat(file).then(() => true, (error) => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

function checkInterrupted(signal) {
  if (signal?.aborted) throw new PreparationError('interrupted', 'preparation interrupted');
}

// Hash link text, but check the destination without traversing it as a subtree.
async function outputEntries(sourceRoot, relativeRoot, refuse) {
  const root = sourcePath(sourceRoot, relativeRoot);
  const run = path.dirname(await realpath(sourceRoot));
  const rows = [];
  const visit = async (directory) => {
    for (const raw of await readdir(path.join(root, directory), { encoding: 'buffer' })) {
      const name = decodeUtf8Strict(raw);
      if (!isRelativePath(name)) throw refuse('unsafe output file name');
      const file = path.posix.join(directory, name);
      const location = sourcePath(root, file);
      const info = await lstat(location);
      if (info.isDirectory()) {
        await visit(file);
        continue;
      }
      const link = info.isSymbolicLink();
      if (link) {
        const target = await realpath(location);
        if (target !== run && !target.startsWith(run + path.sep)) throw refuse(`${file} links outside the run`);
      } else if (!info.isFile()) throw refuse(`${file} is a special file`);
      if (info.size > MAX_INSTALLED_FILE_BYTES) throw new PreparationError('limit:maxInstalledFileBytes', `${file} exceeds the file size limit`);
      const bytes = link ? await readlink(location, { encoding: 'buffer' }) : await readFile(location);
      rows.push([file, link ? 'l' : 'f', bytes.length, sha256Hex(bytes)]);
    }
  };
  try {
    if (!(await lstat(root)).isDirectory()) throw refuse(`${relativeRoot} is not a directory`);
    await visit('');
  } catch (error) {
    if (error instanceof GateInputError) throw error;
    throw refuse(`cannot read ${relativeRoot} (${error.code})`);
  }
  if (!rows.some(([, kind]) => kind === 'f')) throw refuse(`${relativeRoot} has no regular files`);
  return sortedByPath(rows, ([file]) => file);
}

async function installationOf(sourceRoot, root) {
  const entries = await outputEntries(sourceRoot, modulesAt(root), installationMismatch);
  return { root, entriesDigest: encodedDigest('install', [root, entries]), entriesCount: entries.length };
}

async function parserOf(sourceRoot, installations, cause) {
  const root = await realpath(sourceRoot);
  const checker = createRequire(sourcePath(root, CHECKER));
  const unavailable = new PreparationError(cause, 'the checker cannot resolve TypeScript from the installed roots');
  let file;
  try {
    file = await realpath(checker.resolve('typescript'));
  } catch {
    throw unavailable;
  }
  const supplier = installations.find((item) => file.startsWith(sourcePath(root, modulesAt(item.root)) + path.sep));
  if (!supplier) throw unavailable;
  return { root: supplier.root, installationDigest: supplier.entriesDigest };
}

async function generatedOf(sourceRoot, plugin) {
  if (plugin !== 'stdio') return null;
  const entries = await outputEntries(sourceRoot, DIST, mismatch);
  return { root: DIST, entries, producer: { command: 'npm run build', node: process.version, cwd: 'stdio-mcp' } };
}

// Every staged file must be a regular file with the bytes of the same file in DIST. Anything else stops the preparation.
async function removeStagedCopies(sourceRoot, installRoots) {
  const staged = sourcePath(sourceRoot, STAGED_DIST);
  const buyer = path.dirname(staged);
  if (!await exists(staged)) return;
  if (!(await lstat(buyer)).isDirectory()) throw mismatch('the buyer folder is not a directory');
  const built = new Map((await outputEntries(sourceRoot, DIST, mismatch)).map((row) => [row[0], row]));
  for (const row of await outputEntries(sourceRoot, STAGED_DIST, mismatch)) {
    if (row[1] !== 'f' || !isDeepStrictEqual(row, built.get(row[0]))) throw mismatch(`${STAGED_DIST}/${row[0]} is not a copy of the built file`);
  }
  await rm(staged, { recursive: true });
  // In a source without a buyer the build made this folder. It has to be empty now.
  if (!installRoots.includes('stdio-mcp/buyer')) await rmdir(buyer);
}

function identityOf({ target, plugin, mode, runtime, source, candidatePreparation, archives, installations, parser, generated }) {
  const metadataRows = (changes) => changes.map(({ path, beforeSha256, afterSha256 }) => [path, beforeSha256, afterSha256]);
  const candidate = candidatePreparation;
  return encodedDigest('preparation', [
    1, target.commit, target.tree, plugin, mode, runtime.node, source.filesDigest, metadataRows(source.metadataChanges),
    candidate && [candidate.target.commit, candidate.target.tree, metadataRows(candidate.metadataChanges)],
    archives.map(({ name, version, integrity, archiveSha512 }) => [name, version, integrity, archiveSha512]),
    installations.map(({ root, entriesDigest, entriesCount }) => [root, entriesDigest, entriesCount]),
    [parser.root, parser.installationDigest],
    generated && [generated.root, generated.entries, generated.producer.command, generated.producer.node, generated.producer.cwd],
  ]);
}

function completeRecord({ target, plugin, mode, source, candidatePreparation, archives }, installations, parser, generated) {
  const record = {
    schemaVersion: 1, target, plugin, mode, runtime: { node: process.version }, source, candidatePreparation,
    archives: [...archives].sort((a, b) => byPathBytes(a.name, b.name) || byPathBytes(a.version, b.version)),
    installations, parser, generated,
  };
  return { ...record, preparationIdentity: identityOf(record), complete: true };
}

async function runNpm(cwd, args, env, signal, cause) {
  const result = await runBounded({ command: 'npm', args, cwd, env, signal, maxOutputBytes: NPM_OUTPUT_BYTES, deadlineMs: NPM_TIMEOUT_MS });
  if (result.status !== 0) throw new PreparationError(cause, `npm ${args[0]} exited ${result.status ?? result.signal}`);
}

/**
 * Binds and installs fresh inputs with bindImportSource's options and builds stdio.
 * The staged copies of the build are compared with DIST and removed, so only DIST holds built files.
 * Returns { runDir, sourceRoot, record } only on completion. Rejects with a GateInputError
 * for binding, install, parser or build failures, including interruption.
 */
export async function prepareImportInputs(options) {
  try {
    const { runDir, sourceRoot, binding } = await bindImportSource(options);
    const { signal } = options;
    const { plugin, cacheDir, installRoots } = binding;
    const env = { ...isolatedNpmEnv(path.dirname(cacheDir)), npm_config_cache: cacheDir };
    if (plugin === 'stdio') {
      for (const built of [DIST, STAGED_DIST]) if (await exists(sourcePath(sourceRoot, built))) throw mismatch('stdio already has build output');
    }
    const rows = await readRows(sourceRoot, { limits: loadConfig().limits });
    if (filesDigestOf(rows) !== binding.source.filesDigest) throw mismatch('source changed before installation');
    const installations = [];
    for (const root of installRoots) {
      await runNpm(sourcePath(sourceRoot, root), INSTALL_ARGS, env, signal, 'install-nonzero');
      installations.push(await installationOf(sourceRoot, root));
    }
    const parser = await parserOf(sourceRoot, installations, 'parser-unavailable');
    if (plugin === 'stdio') {
      await runNpm(path.join(sourceRoot, 'stdio-mcp'), ['run', 'build'], env, signal, 'build-nonzero');
      await removeStagedCopies(sourceRoot, installRoots);
    }
    const generated = await generatedOf(sourceRoot, plugin);
    checkInterrupted(signal);
    return { runDir, sourceRoot, record: completeRecord(binding, installations, parser, generated) };
  } catch (error) {
    if (error instanceof GateInputError) throw error;
    throw mismatch(`cannot prepare inputs (${error.code ?? error.name})`);
  }
}

const validId = (id) => typeof id === 'string' && FULL_OBJECT_ID.test(id);
const validTarget = (value) => hasExactKeys(value, 'commit,tree') && validId(value.commit) && validId(value.tree);
const validChanges = (changes) => isDeepStrictEqual(changes, checkMetadataChanges(changes));
const validRoot = (root) => ['.', 'http-mcp', 'stdio-mcp', 'stdio-mcp/buyer'].includes(root);

function validEntry(row) {
  if (!Array.isArray(row) || row.length !== 4) return false;
  const [file, kind, size, digest] = row;
  return isRelativePath(file) && file.isWellFormed() && !file.includes('\0') && (kind === 'f' || kind === 'l')
    && Number.isSafeInteger(size) && size >= 0 && isSha256(digest);
}

function validGenerated(value) {
  return hasExactKeys(value, 'entries,producer,root') && value.root === DIST
    && Array.isArray(value.entries) && value.entries.every(validEntry) && value.entries.some(([, kind]) => kind === 'f')
    && hasExactKeys(value.producer, 'command,cwd,node') && value.producer.command === 'npm run build'
    && value.producer.cwd === 'stdio-mcp' && typeof value.producer.node === 'string';
}

function validInstallation(item) {
  return hasExactKeys(item, 'entriesCount,entriesDigest,root') && validRoot(item.root)
    && isSha256(item.entriesDigest) && Number.isSafeInteger(item.entriesCount) && item.entriesCount > 0;
}

function validArchive(item) {
  return hasExactKeys(item, 'archiveSha512,integrity,name,version') && typeof item.name === 'string' && typeof item.version === 'string'
    && typeof item.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)
    && typeof item.archiveSha512 === 'string' && /^[0-9a-f]{128}$/.test(item.archiveSha512);
}

/** Checks a saved record's exact shape, its list order and its identity, without reading any prepared file. Throws preparation-mismatch. */
export function checkSavedRecord(record) {
  const keys = 'archives,candidatePreparation,complete,generated,installations,mode,parser,plugin,preparationIdentity,runtime,schemaVersion,source,target';
  if (!hasExactKeys(record, keys)) throw mismatch('incomplete or unexpected preparation fields');
  const { target, plugin, mode, runtime, source, candidatePreparation, archives, installations, parser, generated } = record;
  const candidate = mode === 'candidate';
  const valid = record.schemaVersion === 1 && record.complete === true && validTarget(target)
    && PLUGINS.includes(plugin) && MODES.includes(mode) && hasExactKeys(runtime, 'node') && typeof runtime.node === 'string'
    && hasExactKeys(source, 'filesDigest,materializedFrom,metadataChanges') && isSha256(source.filesDigest)
    && source.materializedFrom === (candidate ? 'external-preparation' : 'git-objects') && validChanges(source.metadataChanges)
    && (candidate ? hasExactKeys(candidatePreparation, 'metadataChanges,target') && validTarget(candidatePreparation.target)
      && validChanges(candidatePreparation.metadataChanges) : candidatePreparation === null && !source.metadataChanges.length)
    && Array.isArray(archives) && archives.every(validArchive) && (candidate || !archives.length)
    && Array.isArray(installations) && installations.length > 0 && installations.every(validInstallation)
    && hasExactKeys(parser, 'installationDigest,root') && validRoot(parser.root) && isSha256(parser.installationDigest)
    && (plugin === 'stdio' ? validGenerated(generated) : generated === null);
  if (!valid || record.preparationIdentity !== identityOf(record)) throw mismatch('invalid preparation record or identity');
}

async function verifiedArchives(sourceRoot, prepares, candidate) {
  const directory = path.join(path.dirname(sourceRoot), 'archives');
  if (candidate) {
    if (!(await lstat(directory)).isDirectory()) throw mismatch('expected a staged archive directory');
  } else if (await exists(directory)) throw mismatch('published inputs have an archive directory');
  const records = await checkSdkPolicy({ sourceRoot, prepares, candidateDir: candidate ? directory : undefined }).catch((error) => {
    if (error.cause === 'sdk-input-refused' || error.cause === 'sdk-input-unavailable') throw mismatch('SDK inputs no longer match their pins');
    throw error;
  });
  const distinct = distinctArchives(records);
  if (candidate) {
    const names = await readdir(directory);
    if (names.length !== distinct.size || names.some((name) => !distinct.has(name))) throw mismatch('the staged archive list differs');
  }
  // Policy has just compared the staged bytes with each lock integrity.
  return [...distinct.values()].map(({ name, version, integrity }) => ({
    name, version, integrity, archiveSha512: Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex'),
  }));
}

async function verifiedBinding({ sourceRoot, repo, targetCommit, plugin, mode, changes, signal }, { prepares, installRoots }) {
  const limits = loadConfig().limits;
  const git = await readTarget({ repo, targetCommit, limits, signal });
  const skip = new Set(installRoots.map(modulesAt));
  if (plugin === 'stdio') skip.add(DIST);
  const rows = await readRows(sourceRoot, { skip, limits });
  requireSameSource(rowsOfTarget(git), rows, changes);
  const target = { commit: git.commit, tree: git.tree };
  const candidate = mode === 'candidate';
  return {
    target, plugin, mode,
    source: sourceRecord(rows, changes, candidate),
    candidatePreparation: candidate ? { target, metadataChanges: changes } : null,
    archives: await verifiedArchives(sourceRoot, prepares, candidate),
  };
}

/**
 * Rechecks a saved record against the caller's target, the staged archives and the installed and built trees without writing.
 * Returns { sourceRoot, pluginRoot, checkerPath } as absolute paths, or rejects with a GateInputError.
 * The caller checks whether the checker itself exists before starting it.
 */
export async function verifyPreparedImportInputs({ sourceRoot, record, repo, targetCommit, plugin, mode, metadataChanges = [], signal }) {
  try {
    checkRequest(plugin, mode, metadataChanges);
    const changes = checkMetadataChanges(metadataChanges);
    if (path.basename(sourceRoot) !== 'source' || !(await lstat(sourceRoot)).isDirectory()) throw mismatch('expected a source directory');
    const root = await realpath(sourceRoot);
    checkSavedRecord(record);
    const entry = await resolveEntry((await readInventory())[plugin], root);
    const installations = [];
    for (const name of entry.installRoots) installations.push(await installationOf(root, name));
    if (!isDeepStrictEqual(installations, record.installations)) throw installationMismatch('installed files differ');
    const parser = await parserOf(root, installations, 'installation-mismatch');
    if (!isDeepStrictEqual(parser, record.parser)) throw installationMismatch('the parser supplier differs');
    const binding = await verifiedBinding({ sourceRoot: root, repo, targetCommit, plugin, mode, changes, signal }, entry);
    const generated = await generatedOf(root, plugin);
    checkInterrupted(signal);
    if (!isDeepStrictEqual(record, completeRecord(binding, installations, parser, generated))) throw mismatch('the saved preparation differs');
    const pluginRoot = path.join(root, plugin === 'stdio' ? 'stdio-mcp' : plugin);
    return { sourceRoot: root, pluginRoot, checkerPath: sourcePath(root, CHECKER) };
  } catch (error) {
    if (error instanceof GateInputError) throw error;
    throw mismatch(`cannot verify inputs (${error.code ?? error.name})`);
  }
}
