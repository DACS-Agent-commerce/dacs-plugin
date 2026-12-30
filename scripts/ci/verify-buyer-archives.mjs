import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseFlags } from '../lib/choice.mjs';
import { compareText, loadConfig } from '../public-gate/gate.mjs';
import { decodeUtf8Strict } from '../public-gate/objects.mjs';
import { writeRecord } from '../public-gate/redact.mjs';
import { repositoryRoots } from '../public-gate/rules-private.mjs';
import { candidateArchiveName, checkSdkInput, MAX_ARCHIVE_BYTES, neededSdkArchiveRecords } from './sdk-input.mjs';

/**
 * The SHA-256 of each approved owner line an approval record must hold, in their order, each with the exact list of
 * packages (`name`, `version`, `integrity`) that its question covers. The first entry covers no version or digest; the
 * second covers exactly the three alpha.2 archives below, the third exactly the three alpha.3 archives and the fourth exactly
 * the three alpha.4 archives, and nothing wider.
 */
const OWNER_APPROVALS = [
  { hash: '5d8df0cdc378591d0092ee79220532b03b2502e51d6f62c00df36a51b4bd9063', packages: [] },
  {
    hash: 'd2f414ed239e8b39b01f2c87ce6c33aa36e513abe7e0c8ce76a2f46585680a19',
    packages: [
      { name: '@kynesyslabs/dacs', version: '0.1.0-alpha.2', integrity: 'sha512-zGrFQ0zxrmqwu5HCRr+IVd3JVTuzoDiliOrZBS1vOM5pEjxMZVWTO3gs79U7f+a4V5XBJwU7iR+RFwn2mGzyUg==' },
      { name: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.2', integrity: 'sha512-lHcHbJfmMtCTfYtyz3yV6jX/56hFBhC3ep7h1gh8BhlhEya/CGBeFb5LzS4ANjxDyHhB4eAjo9MWXXJPG26FfQ==' },
      { name: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.2', integrity: 'sha512-00A77Ug2D08HtJALDh1CgeQHL5a0b8c8OH1QcLCd3EurPK+SomJSKpN2GO80wQ8NyF7UCgQE9HfYIyGBmxx5+w==' },
    ],
  },
  {
    hash: '88e134e90a7ac64bb2c68e68156c01e01fbb590ea812b20c67f2193b34a18fdb',
    packages: [
      { name: '@kynesyslabs/dacs', version: '0.1.0-alpha.3', integrity: 'sha512-D690zk+jGlSg7yqQnRSznTfsV7Cq0PpBRghDlZowkr7bDFUh3RnE+X249ueL9WSHCBHCHaSg0T90vlcYDJ3K2Q==' },
      { name: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.3', integrity: 'sha512-8tc2Tc9C9/R8HQJV+QdZzNjEg1Ydw6/9a8QSmdlvt9Ebi+NZD48x+v9qg0S9N+PK7mEXTLr/2BEhpYEEIZPqRg==' },
      { name: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.3', integrity: 'sha512-bxcRgE1bP0OdrnI82GCtBcXdwpB8VUSS6S9eNhFmub/mp+lOkkF5pTjhXnvJ0qq2+ms0Es1OMPw4C2omcYNKWg==' },
    ],
  },
  {
    hash: 'f99242bd2147ae119e2899e5a88779c03fb7d79d0adfe361f2fc4ff5ab32f5cf',
    packages: [
      { name: '@kynesyslabs/dacs', version: '0.1.0-alpha.4', integrity: 'sha512-1s1OEo99/agZrXX39Vnv1Pn+OFTt+D4zEbwGUqyjjCR26xIhKqkmHeSX5xXiH5ymp8AlIjzTdgiXE6M7fpXPQA==' },
      { name: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.4', integrity: 'sha512-0pcKdqzGYn/6e/R95X9tJxPw10uHxUMz++6aZ9NlhlTZlWGYK4O9C7lmW4x0BuQlFChvxUyYendSc50raIB3Ng==' },
      { name: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.4', integrity: 'sha512-k9OLwQxaG9tJLD9vImQvF9CPfu0lVmfcEyZbB5GZaSW61qp/BpGCch///gDN8x71tI32vhqMktqB270dmWr+TA==' },
    ],
  },
];
const [REFUSED, UNVERIFIABLE] = [1, 2];
const FLAGS = ['--approval-record', '--repo', '--candidate-dir'];
const USAGE = 'the arguments are not --approval-record, --repo and --candidate-dir, each once with a value';
const [MAX_RECORD_BYTES, MAX_LOCK_BYTES] = [16384, 8 * 1024 * 1024];
const [CORE, DEMOSDK] = ['@kynesyslabs/dacs', '@kynesyslabs/demosdk'];
const [HTTP_LOCK, ...BUYER_LOCKS] = ['http-mcp/package-lock.json', 'stdio-mcp/package-lock.json', 'stdio-mcp/buyer/package-lock.json'];
const FETCH_DEADLINE_MS = 30_000;
const MAX_REDIRECTS = 3;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const TAR_BLOCK_BYTES = 512;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
const hexOf = (integrity) => Buffer.from(digestOf(integrity), 'base64').toString('hex');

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
  return { file, repo, candidateDir };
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

/** Returns the record's revision and package lines. Nothing of the record is printed except a well-formed package name. */
function readApprovedLines(file) {
  const record = readObject(file, MAX_RECORD_BYTES, `approval record: not a readable file of 1 to ${MAX_RECORD_BYTES} bytes`, 'approval record: not a JSON object');
  need(!('core' in record) || 'packages' in record, 'approval record: record incomplete');
  need(Array.isArray(record.ownerLines) && record.ownerLines.length === OWNER_APPROVALS.length
    && OWNER_APPROVALS.every(({ hash }, index) => record.ownerLines[index] === hash), 'approval record: the owner lines are not the approved ones');
  need(row({ schemaVersion: (version) => version === 2, revision: text(/\S/), ownerLines: Array.isArray, packages: Array.isArray })(record), 'approval record: malformed fields');
  for (const [index, line] of record.packages.entries()) {
    need(isPackageLine(line), `approval record: malformed package line ${index + 1}`);
    need(line.name !== DEMOSDK, `approval record: "${DEMOSDK}" takes no line`);
    need(record.packages.findIndex((other) => other.name === line.name) === index, `approval record: two lines for "${line.name}"`);
  }
  return { revision: record.revision, lines: record.packages };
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
    const mixed = hexOf(line.integrity) !== line.sha512;
    return [...(mixed ? [`"${name}" ${line.version}: integrity and sha512 of the approval record name different archives`] : []),
      ...difference(name, { ...held, place: first.get(name)?.place }, { ...line, place: 'the approval record' })];
  });
}

/** Refuses any record package not covered by the pinned list of one of the owner lines. */
function checkApprovalCoverage(lines) {
  const covered = (line) => OWNER_APPROVALS.some(({ packages }) => packages.some((entry) => entry.name === line.name && entry.version === line.version && entry.integrity === line.integrity));
  stop(REFUSED, [...lines].sort((a, b) => compareText(a.name, b.name)).filter((line) => !covered(line)).map(({ name, version }) => `"${name}" ${version}: not covered by the owner's approval`));
}

/** Refuses any record locator with credentials, explicit port, query, fragment or a path not ending in the package's canonical archive filename. */
function checkLocators(lines) {
  const bad = [...lines].sort((a, b) => compareText(a.name, b.name)).filter((line) => {
    const url = new URL(line.locator);
    return url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || url.search !== '' || url.hash !== ''
      || !url.pathname.endsWith(`/${candidateArchiveName(line)}`);
  });
  stop(REFUSED, bad.map(({ name, version }) => `"${name}" ${version}: unsafe archive locator`));
}

/** Follows at most MAX_REDIRECTS manual redirects under the shared AbortSignal; never logs redirect queries. */
async function fetchArchiveResponse(item, signal) {
  let current = new URL(item.locator);
  for (let hops = 0; ; hops += 1) {
    let response;
    try {
      response = await fetch(current.href, { redirect: 'manual', credentials: 'omit', signal });
    } catch {
      stop(UNVERIFIABLE, [`"${item.name}": download failed`]);
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      stop(UNVERIFIABLE, [`"${item.name}": download failed with status ${response.status}`]);
    }
    await response.body?.cancel().catch(() => {});
    if (hops >= MAX_REDIRECTS) stop(REFUSED, [`"${item.name}": too many redirects`]);
    const location = response.headers.get('location');
    need(typeof location === 'string' && location.length > 0, `"${item.name}": redirect missing Location`);
    let next;
    try { next = new URL(location, current); } catch { /* stops below */ }
    need(next !== undefined, `"${item.name}": malformed redirect Location`);
    const safeHost = item.name === DEMOSDK
      ? next.hostname === 'registry.npmjs.org'
      : next.hostname === current.hostname || (current.hostname === 'github.com' && next.hostname === 'release-assets.githubusercontent.com');
    if (next.protocol !== 'https:' || next.username !== '' || next.password !== '' || next.port !== '' || !safeHost) {
      stop(REFUSED, [`"${item.name}": unsafe redirect`]);
    }
    current = next;
  }
}

/**
 * Local tar-header reader (adapted from http-mcp/scripts/candidate-archives.mjs, whose readPackageJson is unexported and returns only package.json;
 * here we also need core's ./wire export target text in the same pass without executing or importing any archive file).
 */
function inspectArchive(bytes, item) {
  let tar;
  try { tar = gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED_BYTES }); } catch { /* stops below */ }
  need(tar !== undefined, `"${item.name}": archive could not be unpacked`);
  const entries = new Map();
  let pkg = null;
  let rootPrefix = null;
  for (let offset = 0; offset + TAR_BLOCK_BYTES <= tar.length;) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, end) => header.toString('utf8', start, end).replace(/\0.*$/s, '');
    const size = parseInt(field(124, 136).trim() || '0', 8);
    need(!Number.isNaN(size) && size >= 0, `"${item.name}": archive is malformed`);
    const prefix = field(345, 500);
    const rawName = field(0, 100);
    const fullName = (prefix ? `${prefix}/${rawName}` : rawName).replace(/^\.\//, '');
    const body = offset + TAR_BLOCK_BYTES;
    need(body + size <= tar.length, `"${item.name}": archive is truncated`);
    const slice = tar.subarray(body, body + size);
    if (/^[^/]+\/package\.json$/.test(fullName)) {
      rootPrefix = fullName.slice(0, fullName.indexOf('/'));
      try { pkg = JSON.parse(decodeUtf8Strict(slice)); } catch { /* stops below */ }
    } else if (item.name === CORE) {
      entries.set(fullName, slice);
    }
    offset = body + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  }
  need(isObject(pkg) && pkg.name === item.name && pkg.version === item.version, `"${item.name}": archive package.json does not match ${item.version}`);
  if (item.name !== CORE) return;
  const wireExport = pkg.exports?.['./wire'];
  const target = typeof wireExport === 'string' ? wireExport : wireExport?.import ?? wireExport?.default;
  need(typeof target === 'string' && target.startsWith('./') && !target.includes('..'), `"${CORE}": missing ./wire export`);
  const wireBytes = entries.get(`${rootPrefix}/${target.slice(2)}`);
  const wireText = wireBytes ? decodeUtf8Strict(wireBytes) : null;
  need(wireText !== null && wireText.includes('TP1_APPROVED_IDENTITY_RECORD'), `"${CORE}": missing TP1_APPROVED_IDENTITY_RECORD in ./wire`);
}

/** Downloads all archives concurrently under one shared deadline, checks sha512 and contents, and removes every file on any failure. */
async function downloadAndVerify({ revision, repo, candidateDir, lines }) {
  const stdioLock = readObject(path.join(repo, BUYER_LOCKS[0]), MAX_LOCK_BYTES, `${BUYER_LOCKS[0]} is not a readable JSON object`);
  const demoEntry = stdioLock.packages?.[`node_modules/${DEMOSDK}`];
  need(isObject(demoEntry) && isVersion(demoEntry.version) && isIntegrity(demoEntry.integrity) && isOwnAddress(DEMOSDK, demoEntry.resolved), `${BUYER_LOCKS[0]} has no readable entry of "${DEMOSDK}"`);
  const items = [
    ...lines.map(({ name, version, integrity, sha512, locator }) => ({ name, version, integrity, sha512, locator })),
    { name: DEMOSDK, version: demoEntry.version, integrity: demoEntry.integrity, sha512: hexOf(demoEntry.integrity), locator: demoEntry.resolved },
  ].sort((a, b) => compareText(a.name, b.name));

  const controller = new AbortController();
  const written = [];
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, FETCH_DEADLINE_MS);

  const downloadOne = async (item) => {
    const response = await fetchArchiveResponse(item, controller.signal);
    const declared = response.headers.get('content-length');
    const expectedLen = declared !== null && /^\d+$/.test(declared.trim()) ? Number(declared.trim()) : null;
    const dest = path.join(candidateDir, candidateArchiveName(item));
    const handle = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    written.push(dest);
    const hash = createHash('sha512');
    let total = 0;
    try {
      if (response.body) {
        for await (const chunk of response.body) {
          total += chunk.byteLength;
          if (total > MAX_ARCHIVE_BYTES) {
            await response.body.cancel().catch(() => {});
            stop(UNVERIFIABLE, [`"${item.name}": archive exceeds ${MAX_ARCHIVE_BYTES} bytes`]);
          }
          hash.update(chunk);
          await handle.write(chunk);
        }
      }
    } catch (error) {
      if (error instanceof Stop) throw error;
      stop(UNVERIFIABLE, [`"${item.name}": download interrupted or truncated`]);
    } finally {
      await handle.close();
    }
    if (expectedLen !== null && total !== expectedLen) stop(UNVERIFIABLE, [`"${item.name}": archive download truncated`]);
    const actualHex = hash.digest('hex');
    if (actualHex !== item.sha512) stop(UNVERIFIABLE, [`"${item.name}": downloaded archive sha512 mismatch`]);
    inspectArchive(readFileSync(dest), item);
  };

  const tasks = items.map((item) => downloadOne(item));
  try {
    await Promise.all(tasks);
  } catch (error) {
    controller.abort();
    await Promise.allSettled(tasks);
    for (const dest of written) rmSync(dest, { force: true });
    if (timedOut) stop(UNVERIFIABLE, ['archive download timed out']);
    throw error;
  } finally {
    clearTimeout(timer);
  }

  const receipt = `${JSON.stringify({ revision, candidateDir, archives: items.map(({ name, version, sha512 }) => ({ name, version, sha512 })) })}\n`;
  await writeRecord(receipt, 'verify-buyer-archives.stdout');
}

try {
  const { file, repo, candidateDir } = readPaths(process.argv.slice(2));
  const [{ revision, lines }, first] = [readApprovedLines(file), compareLocks(repo)];
  const { exitCode, report } = await checkSdkInput({ prepare: 'buyer', repo });
  const causes = report.roots.filter(({ state }) => ['refused', 'unverifiable', 'legacy-unavailable'].includes(state)).map(({ root, cause }) => `${root} ${cause}`);
  stop(exitCode, exitCode ? [`the SDK input is ${exitCode === REFUSED ? 'refused' : 'unavailable'}: ${causes.join(', ')}`] : []);
  stop(REFUSED, disagreements(await neededSdkArchiveRecords({ prepare: 'buyer', repo }), lines, first));
  checkApprovalCoverage(lines);
  checkLocators(lines);
  await downloadAndVerify({ revision, repo, candidateDir, lines });
} catch (error) {
  process.exitCode = error.exitCode ?? UNVERIFIABLE;
  const lines = error instanceof Stop ? error.lines : [error.cause === 'bad-arguments' ? USAGE : 'the check could not finish'];
  await writeRecord(lines.map((line) => `${line}\n`).join(''), 'verify-buyer-archives.stderr');
}
