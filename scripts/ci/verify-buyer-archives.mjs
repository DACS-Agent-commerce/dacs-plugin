import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseFlags } from '../lib/choice.mjs';
import { compareText, loadConfig } from '../public-gate/gate.mjs';
import { decodeUtf8Strict } from '../public-gate/objects.mjs';
import { writeRecord } from '../public-gate/redact.mjs';
import { repositoryRoots } from '../public-gate/rules-private.mjs';
import { checkSdkInput, neededSdkArchiveRecords } from './sdk-input.mjs';

/**
 * The SHA-256 of each approved owner line an approval record must hold, in their order. These hashes and the repository variable with
 * the record are public, so a record that holds them proves nothing by itself: the protection is who may set that variable.
 */
const OWNER_LINE_HASHES = ['5d8df0cdc378591d0092ee79220532b03b2502e51d6f62c00df36a51b4bd9063', '798e85c52afa6a4bc78ec439471d117f4b3c9cc87f3e885a9c2d083d1c55247a'];
const [REFUSED, UNVERIFIABLE] = [1, 2];
const FLAGS = ['--approval-record', '--repo', '--candidate-dir'];
const USAGE = 'the arguments are not --approval-record, --repo and --candidate-dir, each once with a value';
const [MAX_RECORD_BYTES, MAX_LOCK_BYTES] = [16384, 8 * 1024 * 1024];
const [CORE, DEMOSDK] = ['@kynesyslabs/dacs', '@kynesyslabs/demosdk'];
const [HTTP_LOCK, ...BUYER_LOCKS] = ['http-mcp/package-lock.json', 'stdio-mcp/package-lock.json', 'stdio-mcp/buyer/package-lock.json'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (pattern) => (value) => typeof value === 'string' && pattern.test(value);
const row = (fields) => (value) => isObject(value) && Object.keys(value).length === Object.keys(fields).length
  && Object.entries(fields).every(([key, accept]) => Object.hasOwn(value, key) && accept(value[key]));
const isName = text(/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i);
const isVersion = text(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
const isIntegrity = text(/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/); // the one base64 spelling of 64 bytes
const isAddress = text(/^https:\/\/[^/?#@]+\/(?!(?:.*\/)?latest(?:\/|$))[^?#]+$/); // no credentials, query, fragment or path part `latest`
const SOURCE = { repository: text(/^DACS-Agent-commerce\/dacs-sdk$/), commit: text(/^[0-9a-f]{40}$/) };
const PROVENANCES = [row({ kind: text(/^source-rebuild$/), ...SOURCE }), row({ kind: text(/^workflow-artifact$/), ...SOURCE, runId: text(/^\d+$/), artifactId: text(/^\d+$/) })];
const isPackageLine = row({
  name: isName, version: isVersion, integrity: isIntegrity, sha512: text(/^[0-9a-f]{128}$/),
  provenance: (value) => PROVENANCES.some((accept) => accept(value)), locator: (value) => isAddress(value) && URL.canParse(value) && new URL(value).href === value,
});
/** True when `resolved` is written exactly as the registry's address of an archive of the package `name`, with nothing encoded and no further path part. */
const isOwnAddress = (name, resolved) => {
  const folder = `https://registry.npmjs.org/${name}/-/`;
  return isName(name) && typeof resolved === 'string' && resolved.startsWith(folder) && /^[\w.+-]+\.tgz$/.test(resolved.slice(folder.length));
};
const digestOf = (integrity) => integrity.split('-')[1];

/** Thrown to end the check with an exit code and the lines to print. */
class Stop extends Error {}
const stop = (exitCode, lines) => { if (lines.length) throw Object.assign(new Stop(), { exitCode, lines }); };
const need = (valid, line) => stop(UNVERIFIABLE, valid ? [] : [line]);
/** The real path of `file`; of a missing one, that of its nearest existing parent with the rest added. */
const realPathOf = (file) => { try { return realpathSync.native(file); } catch { return path.join(realPathOf(path.dirname(file)), path.basename(file)); } };

/** Refuses relative paths, a checkout inside another repository folder, and a record or an archive folder inside the checkout. */
function readPaths(argv) {
  const flags = parseFlags(argv, FLAGS);
  need(FLAGS.every((flag) => flags[flag]), USAGE);
  stop(REFUSED, FLAGS.filter((flag) => !path.isAbsolute(flags[flag])).map((flag) => `${flag} is not an absolute path`));
  const [file, repo, candidateDir] = FLAGS.map((flag) => path.resolve(flags[flag]));
  const isFolder = (folder) => statSync(folder, { throwIfNoEntry: false })?.isDirectory();
  need(isFolder(repo), '--repo is not an existing folder');
  const [top, roots] = [realPathOf(repo), repositoryRoots(repo, loadConfig().limits)];
  const isIn = (folders, target) => folders.some((folder) => path.relative(folder, target).split(path.sep)[0] !== '..');
  stop(REFUSED, isIn(roots.filter((root) => root !== top), top) ? ['--repo is inside another repository folder'] : []);
  stop(REFUSED, [[FLAGS[0], file], [FLAGS[2], candidateDir]].filter(([, target]) => isIn(roots, realPathOf(target))).map(([flag]) => `${flag} is inside the checkout`));
  need(isFolder(candidateDir), '--candidate-dir is not an existing folder');
  return { file, repo };
}

/** Returns the JSON object in a regular file of 1 to `limit` bytes; a link is not followed. */
function readObject(file, limit, unreadable, malformed = unreadable) {
  let descriptor, bytes, value;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const found = fstatSync(descriptor);
    if (found.isFile() && found.size > 0 && found.size <= limit) bytes = readFileSync(descriptor);
  } catch { /* stops below */ } finally { if (descriptor !== undefined) closeSync(descriptor); }
  need(bytes, unreadable);
  try { value = JSON.parse(decodeUtf8Strict(bytes)); } catch { /* stops below */ }
  need(isObject(value), malformed);
  return value;
}

/** Returns the record's package lines. Nothing of the record is printed except a well-formed package name. */
function readApprovedLines(file) {
  const record = readObject(file, MAX_RECORD_BYTES, `approval record: not a readable file of 1 to ${MAX_RECORD_BYTES} bytes`, 'approval record: not a JSON object');
  need(!('core' in record) || 'packages' in record, 'approval record: record incomplete');
  need(Array.isArray(record.ownerLines) && record.ownerLines.length === OWNER_LINE_HASHES.length
    && OWNER_LINE_HASHES.every((hash, index) => record.ownerLines[index] === hash), 'approval record: the owner lines are not the two approved ones');
  need(row({ schemaVersion: (version) => version === 2, revision: text(/\S/), ownerLines: Array.isArray, packages: Array.isArray })(record), 'approval record: malformed fields');
  for (const [index, line] of record.packages.entries()) {
    need(isPackageLine(line), `approval record: malformed package line ${index + 1}`);
    need(line.name !== DEMOSDK, `approval record: "${DEMOSDK}" takes no line`);
    need(record.packages.findIndex((other) => other.name === line.name) === index, `approval record: two lines for "${line.name}"`);
  }
  return record.packages;
}

/** One line naming both places when `first` and `second` are not the same archive of the package `name`, else none. */
function difference(name, first, second) {
  if (first.version === second.version && first.integrity === second.integrity) return [];
  const [one, other] = [first, second].map(({ place, version, integrity }) => `${place} ${version} ${digestOf(integrity).slice(0, 16)}`);
  return [`"${name}" ${first.version}: ${first.version === second.version ? 'same version, different archive' : 'different version'}: ${one}, ${other}`];
}

/** Refuses an SDK package under another name, an entry whose address is not its own package's and copies of one package that differ, core also from the http-mcp lock. Returns each package's first copy. */
function compareLocks(repo) {
  const entriesOf = (place) => Object.entries(readObject(path.join(repo, place), MAX_LOCK_BYTES, `${place} is not a readable JSON object`).packages ?? {})
    .filter(([key]) => key !== '').map(([key, entry]) => ({ version: entry?.version, integrity: entry?.integrity, claims: [entry?.name, entry?.resolved], key, place, name: key.split('node_modules/').at(-1) }));
  const isPinned = (entry) => isVersion(entry?.version) && text(/^sha512-[A-Za-z0-9+/]{86}==$/)(entry.integrity); // the shape the SDK input check accepts
  const pin = entriesOf(HTTP_LOCK).find(({ key }) => key === `node_modules/${CORE}`);
  need(isPinned(pin), `${HTTP_LOCK} has no readable entry of "${CORE}"`);
  const [entries, first] = [BUYER_LOCKS.flatMap(entriesOf), new Map()];
  const decode = (value) => (typeof value === 'string' ? value.replaceAll(/%40|%2f/gi, (part) => (part === '%40' ? '@' : '/')) : value);
  const problems = entries.flatMap((entry) => {
    const { name, claims, place } = entry;
    if (!/^@kynesyslabs\/[^/]+$/.test(name)) {
      if ([name, ...claims].map(decode).some(text(/dacs|@kynesyslabs\//i))) return [`${JSON.stringify(name)}: an SDK package under another name in ${place}`];
      return isOwnAddress(claims[0] ?? name, claims[1]) ? [] : [`${JSON.stringify(name)}: not the registry address of its own package in ${place}`];
    }
    if (!isPinned(entry)) return []; // the SDK input check names the cause
    if (!first.has(name)) first.set(name, entry);
    return name === CORE ? difference(name, entry, pin) : difference(name, first.get(name), entry);
  });
  const missing = BUYER_LOCKS.filter((place) => !entries.some((entry) => entry.place === place && entry.name === CORE));
  stop(REFUSED, [...problems, ...missing.map((place) => `"${CORE}": missing from ${place}`)]);
  return first;
}

/** Every disagreement between the packages the buyer preparation installs and the record's lines, in name order. */
function disagreements(needed, lines, first) {
  const [locked, approved] = [needed, lines].map((list) => new Map(list.filter(({ name }) => name !== DEMOSDK).map((item) => [item.name, item])));
  return [...new Set([...locked.keys(), ...approved.keys()])].sort(compareText).flatMap((name) => {
    const [held, line] = [locked.get(name), approved.get(name)];
    if (!line) return [`"${name}" ${held.version}: no line in the approval record`];
    if (!held) return [`"${name}" ${line.version}: no buyer lock holds it`];
    const mixed = Buffer.from(digestOf(line.integrity), 'base64').toString('hex') !== line.sha512;
    return [...(mixed ? [`"${name}" ${line.version}: integrity and sha512 of the approval record name different archives`] : []),
      ...difference(name, { ...held, place: first.get(name)?.place }, { ...line, place: 'the approval record' })];
  });
}

try {
  const { file, repo } = readPaths(process.argv.slice(2));
  const [lines, first] = [readApprovedLines(file), compareLocks(repo)];
  const { exitCode, report } = await checkSdkInput({ prepare: 'buyer', repo });
  const causes = report.roots.filter(({ state }) => ['refused', 'unverifiable', 'legacy-unavailable'].includes(state)).map(({ root, cause }) => `${root} ${cause}`);
  stop(exitCode, exitCode ? [`the SDK input is ${exitCode === REFUSED ? 'refused' : 'unavailable'}: ${causes.join(', ')}`] : []);
  stop(REFUSED, disagreements(await neededSdkArchiveRecords({ prepare: 'buyer', repo }), lines, first));
  need(false, 'archive download unavailable'); // nothing fetches the archives yet, so even full agreement is unverifiable
} catch (error) {
  process.exitCode = error.exitCode ?? UNVERIFIABLE;
  const lines = error instanceof Stop ? error.lines : [error.cause === 'bad-arguments' ? USAGE : 'the check could not finish'];
  await writeRecord(lines.map((line) => `${line}\n`).join(''), 'verify-buyer-archives.stderr');
}
