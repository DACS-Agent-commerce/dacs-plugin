import { spawn } from 'node:child_process';

/** A full object id (SHA-1 or SHA-256 repository); abbreviations and ref names are never accepted. */
export const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const LISTING_HEADER = /^(\d{6}) (blob|commit) ([0-9a-f]{40,64}) +(\d+|-)$/;
const KIND_BY_MODE = { 120000: 'symlink', 160000: 'submodule' };
const BATCH_RECORD_SLACK_BYTES = 130;
const SMALL_REPLY_BYTES = 256;
const MAX_TAG_CHAIN = 16;
const TAG_REF_PREFIX = 'refs/tags/';
const TAG_OBJECT_LINE = /^object ([0-9a-f]{40,64})\n/;
const NON_COMMIT_TYPES = new Set(['blob', 'tree', 'tag']);
const STDERR_CAPTURE_CHARS = 1024;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A refusal to continue; `cause` names why: timeout, interrupted, output-limit, git-refused, unknown-commit, limit:<name>, ... */
export class GateInputError extends Error {
  constructor(cause, message) {
    super(message);
    this.name = 'GateInputError';
    this.cause = cause;
  }
}

/** Decodes `bytes` as UTF-8 keeping a leading byte-order mark; returns null when they are not valid UTF-8. */
export function decodeUtf8Strict(bytes) {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function abortCause(error, { reason }, callerSignal) {
  if (reason instanceof GateInputError) return reason;
  if (reason?.name === 'TimeoutError') return new GateInputError('timeout', 'git did not finish before its deadline');
  if (callerSignal.aborted) return new GateInputError('interrupted', 'the read was cancelled before git finished');
  return new GateInputError('git-unavailable', `git could not run (${error.code ?? error.name})`);
}

/**
 * The environment of every git run: the caller's, without any GIT_ variable, so git finds the repository from `--repo` alone.
 * In a partial clone git may not fetch a missing object from the remote: it refuses the read instead.
 */
export function gitEnvironment() {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  return { ...Object.fromEntries(inherited), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

/** Runs git with a byte cap and a deadline; resolves { status, stdout, stderr } whatever the exit status. */
function runGit({ repo, args, input, maxBytes, limits, signal }) {
  return new Promise((resolve, reject) => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(limits.gitDeadlineMs)]);
    const child = spawn('git', ['-C', repo, ...args], { env: gitEnvironment(), signal: bounded });
    const chunks = [];
    let received = 0;
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      received += chunk.length;
      if (received <= maxBytes) return chunks.push(chunk);
      child.kill('SIGKILL');
      return reject(new GateInputError('output-limit', `git ${args[0]} produced more than ${maxBytes} bytes`));
    });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(0, STDERR_CAPTURE_CHARS); });
    child.stdin.on('error', () => {});
    child.on('error', (error) => reject(abortCause(error, bounded, signal)));
    child.on('close', (status) => resolve({ status, stdout: Buffer.concat(chunks), stderr }));
    child.stdin.end(input);
  });
}

const refused = ({ args }, { status, stderr }) => new GateInputError('git-refused', `git ${args[0]} exited ${status}: ${stderr.trim()}`);

async function git(options) {
  const result = await runGit(options);
  if (result.status !== 0) throw refused(options, result);
  return result.stdout;
}

/**
 * The error for an id that does not peel to a commit: not-a-commit when the object is a blob, a tree or a tag, unknown-commit
 * when it does not exist, and git-refused for any other object (such as a commit object git stores but cannot parse).
 */
async function missingCommitCause(small, commit) {
  const type = await runGit({ ...small, args: ['cat-file', '-t', commit] });
  if (type.status !== 0) return new GateInputError('unknown-commit', 'the repository has no such commit');
  const named = type.stdout.toString().trim();
  return NON_COMMIT_TYPES.has(named)
    ? new GateInputError('not-a-commit', `--commit names a ${named}, not a commit`)
    : new GateInputError('git-refused', `git could not read the object --commit names as a commit (git reports its type as ${JSON.stringify(named)})`);
}

async function resolveTree(base, commit) {
  if (!FULL_OBJECT_ID.test(commit)) throw new GateInputError('not-a-commit', '--commit must be a full 40- or 64-hex object id');
  const small = { ...base, maxBytes: SMALL_REPLY_BYTES };
  const commitOptions = { ...small, args: ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`] };
  const found = await runGit(commitOptions);
  if (found.status === 1) throw await missingCommitCause(small, commit);
  if (found.status !== 0) throw refused(commitOptions, found);
  if (found.stdout.toString().trim() !== commit) throw new GateInputError('not-a-commit', '--commit names an object that is not itself a commit');
  return (await git({ ...small, args: ['rev-parse', `${commit}^{tree}`] })).toString().trim();
}

function parseListing(listing, limits) {
  const entries = [];
  for (let start = 0; start < listing.length; start = listing.indexOf(0, start) + 1) {
    const end = listing.indexOf(0, start);
    const tab = listing.indexOf(9, start);
    const header = tab < 0 || tab > end ? null : LISTING_HEADER.exec(listing.toString('latin1', start, tab));
    if (!header) throw new GateInputError('malformed-listing', 'git ls-tree returned a record this gate cannot parse');
    if (entries.length >= limits.maxTreeObjects) throw new GateInputError('limit:maxTreeObjects', `the tree holds more than ${limits.maxTreeObjects} objects`);
    const [, mode, , oid, size] = header;
    const pathBytes = Buffer.from(listing.subarray(tab + 1, end));
    const path = decodeUtf8Strict(pathBytes);
    const kind = KIND_BY_MODE[mode] ?? 'blob';
    const problem = (path === null && 'invalid-utf8-path') || (kind === 'submodule' && 'submodule') || (Number(size) > limits.maxBlobBytes && 'limit:maxBlobBytes') || null;
    entries.push({ position: entries.length + 1, pathBytes, path, mode, kind, oid, size: Number(size), problem, bytes: null });
  }
  if (entries.length === 0) throw new GateInputError('empty-tree', 'the commit has no files');
  return entries;
}

function parseBatch(output, wanted) {
  const blobs = new Map();
  let offset = 0;
  for (const [oid, size] of wanted) {
    const lineEnd = output.indexOf(10, offset);
    const header = lineEnd < 0 ? '' : output.toString('latin1', offset, lineEnd);
    if (header.endsWith(' missing')) throw new GateInputError('missing-object', 'the repository is missing a blob its tree names');
    const end = lineEnd + 1 + size;
    if (header !== `${oid} blob ${size}` || output[end] !== 10) throw new GateInputError('malformed-batch', 'git cat-file returned an unexpected record');
    blobs.set(oid, output.subarray(lineEnd + 1, end));
    offset = end + 1;
  }
  if (offset !== output.length) throw new GateInputError('malformed-batch', 'git cat-file returned trailing bytes');
  return blobs;
}

async function readBlobs(base, entries) {
  const readable = entries.filter((entry) => !entry.problem);
  const pathBytesTotal = readable.reduce((sum, entry) => sum + entry.size, 0);
  if (pathBytesTotal > base.limits.maxTotalBlobBytes) throw new GateInputError('limit:maxTotalBlobBytes', `the blobs hold more than ${base.limits.maxTotalBlobBytes} bytes`);
  const wanted = new Map(readable.map((entry) => [entry.oid, entry.size]));
  if (wanted.size === 0) return new Map();
  const input = `${[...wanted.keys()].join('\n')}\n`;
  const distinctBytes = [...wanted.values()].reduce((sum, size) => sum + size, 0);
  return parseBatch(await git({ ...base, args: ['cat-file', '--batch'], input, maxBytes: distinctBytes + wanted.size * BATCH_RECORD_SLACK_BYTES }), wanted);
}

function parseCommits(output, rows, limits) {
  let offset = 0;
  return rows.map(([sha, ...parents]) => {
    const lineEnd = output.indexOf(10, offset);
    const header = /^([0-9a-f]{40,64}) commit (\d+)$/.exec(lineEnd < 0 ? '' : output.toString('latin1', offset, lineEnd));
    if (!header || header[1] !== sha) throw new GateInputError('malformed-batch', 'git cat-file returned an unexpected record');
    if (Number(header[2]) > limits.maxBlobBytes) throw new GateInputError('limit:maxBlobBytes', `a commit object is over ${limits.maxBlobBytes} bytes`);
    const end = lineEnd + 1 + Number(header[2]);
    if (output[end] !== 10) throw new GateInputError('malformed-batch', 'git cat-file returned an unexpected record');
    offset = end + 1;
    return { sha, parents, raw: output.subarray(lineEnd + 1, end) };
  });
}

/**
 * Reads the annotated tags that `object` (a ref name or object id) names, outermost first, through tags of tags down to the
 * first object that is not a tag. Returns [{ sha, raw }] with `raw` the tag object (headers, blank line, message); empty when
 * `object` is not a tag. Throws GateInputError for a chain over MAX_TAG_CHAIN tags, a tag without an object line, a limit, a
 * timeout, an interrupt or a git failure.
 */
async function readTagChain(base, object) {
  const tags = [];
  let named = object;
  for (;;) {
    const type = (await git({ ...base, maxBytes: SMALL_REPLY_BYTES, args: ['cat-file', '-t', named] })).toString().trim();
    if (type !== 'tag') return tags;
    if (tags.length === MAX_TAG_CHAIN) throw new GateInputError('limit:maxTagChain', `a tag names more than ${MAX_TAG_CHAIN} tags in a chain`);
    const sha = (await git({ ...base, maxBytes: SMALL_REPLY_BYTES, args: ['rev-parse', '--verify', named] })).toString().trim();
    const raw = await git({ ...base, maxBytes: base.limits.maxBlobBytes, args: ['cat-file', 'tag', sha] });
    const next = TAG_OBJECT_LINE.exec(raw.toString('latin1'));
    if (!next) throw new GateInputError('malformed-batch', 'git cat-file returned a tag without an object line');
    tags.push({ sha, raw });
    named = next[1];
  }
}

/** The tag name written in the `tag` header of a raw tag object; null when it has none. */
function embeddedTagName(raw) {
  const split = raw.indexOf('\n\n');
  const headers = (split < 0 ? raw : raw.subarray(0, split)).toString('utf8').split('\n');
  return headers.find((header) => header.startsWith('tag '))?.slice('tag '.length) ?? null;
}

/** Runs `rev-parse` on `expression` for one object id, and returns it; null when git finds no such object. */
async function objectIdOf(base, expression) {
  const options = { ...base, args: ['rev-parse', '--verify', '--quiet', expression] };
  const found = await runGit(options);
  if (found.status === 1) return null;
  if (found.status !== 0) throw refused(options, found);
  return found.stdout.toString().trim();
}

/** Resolves one `--refs` item (a ref name or a full object id) to { given, name, object, commit, tags }; see resolveSelectedRefs. */
async function resolveSelectedRef(base, given) {
  if (given === '' || given.startsWith('-')) throw new GateInputError('bad-ref', 'a ref must not be empty or start with a dash');
  const object = await objectIdOf(base, given);
  const commit = object && await objectIdOf(base, `${object}^{commit}`);
  if (!commit) throw new GateInputError('unknown-ref', 'the repository has no commit for one of the refs');
  const name = (await git({ ...base, args: ['rev-parse', '--symbolic-full-name', given] })).toString().trim() || null;
  // Only a ref's full name or a full object id is reported, so any other expression would give a report an object id's.
  if (name === null && !FULL_OBJECT_ID.test(given)) throw new GateInputError('bad-ref', 'a ref must be a ref name or a full object id');
  const tags = await readTagChain(base, object);
  if (name?.startsWith(TAG_REF_PREFIX) && tags.length > 0 && embeddedTagName(tags[0].raw) !== name.slice(TAG_REF_PREFIX.length)) {
    throw new GateInputError('tag-name-mismatch', 'a selected tag ref is not named as its tag object names itself');
  }
  return { given, name, object, commit, tags };
}

/**
 * Resolves every `refs` item (ref names or full object ids) as history mode selects it. Returns [{ given, name, object, commit,
 * tags }]: `given` is the item as written, `name` its full ref name (null for an object id), `object` the
 * object id it points to (the outermost tag object for an annotated tag), `commit` the commit that object peels to and `tags`
 * the tag objects in between as { sha, raw }, outermost first. Throws GateInputError for an unusable ref, a tag ref whose name
 * differs from the name inside its tag object, an item that is neither a ref name nor a full object id, a limit, a timeout, an interrupt or a malformed git reply.
 */
export async function resolveSelectedRefs({ repo, refs, limits, signal = new AbortController().signal }) {
  const base = { repo, limits, signal, maxBytes: SMALL_REPLY_BYTES };
  const selected = [];
  for (const given of refs) selected.push(await resolveSelectedRef(base, given));
  return selected;
}

/**
 * The report's list of selected refs: one { ref, object, commit } for each distinct selection, sorted, `ref` being the full
 * ref name or null when the item was an object id. Equal for two runs exactly when they selected the same names and objects.
 */
export function describeSelectedRefs(selected) {
  const described = new Map(selected.map(({ name, object, commit }) => {
    const entry = { ref: name, object, commit };
    return [JSON.stringify(entry), entry];
  }));
  return [...described.entries()].sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0)).map(([, entry]) => entry);
}

/**
 * Reads every commit reachable from `refs` (ref names or full object ids), parents before children, and every annotated tag
 * among the refs, through tags of tags. Returns { selected, heads, commits, tags }: `selected` is what resolveSelectedRefs
 * returns, `heads` are the object ids of the commits the refs name, `commits` are { sha, parents, raw } with `raw` the commit
 * object (headers, blank line, message), `tags` are { sha, raw } with `raw` the tag object in the same form. Throws
 * GateInputError for an unusable ref, a tag ref named differently from its tag object, a limit, a timeout, an interrupt or a
 * malformed git reply.
 */
export async function readHistory({ repo, refs, limits, signal = new AbortController().signal }) {
  const base = { repo, limits, signal, maxBytes: SMALL_REPLY_BYTES };
  const shallow = (await git({ ...base, args: ['rev-parse', '--is-shallow-repository'] })).toString().trim();
  if (shallow !== 'false') throw new GateInputError('shallow-history', 'the repository is a shallow clone, so its history is cut off');
  const selected = await resolveSelectedRefs({ repo, refs, limits, signal });
  const heads = selected.map(({ commit }) => commit);
  const tags = new Map(selected.flatMap((ref) => ref.tags).map((tag) => [tag.sha, tag]));
  const listing = await git({ ...base, maxBytes: limits.maxListingBytes, args: ['rev-list', '--topo-order', '--reverse', '--parents', ...new Set(heads), '--'] });
  const rows = listing.toString('latin1').split('\n').filter(Boolean).map((line) => line.split(' '));
  if (rows.length > limits.maxHistoryCommits) throw new GateInputError('limit:maxHistoryCommits', `the history holds more than ${limits.maxHistoryCommits} commits`);
  const input = `${rows.map(([sha]) => sha).join('\n')}\n`;
  const output = await git({ ...base, maxBytes: limits.maxTotalBlobBytes, args: ['cat-file', '--batch'], input });
  return { selected, heads: [...new Set(heads)].sort(), commits: parseCommits(output, rows, limits), tags: [...tags.values()] };
}

/** Throws GateInputError('unexpected-root') unless `commits` have exactly one root commit and, when `expectedRoot` is given, it is that one. */
export function requireExpectedRoot(commits, expectedRoot) {
  const roots = commits.filter((commit) => commit.parents.length === 0).map((commit) => commit.sha);
  if (roots.length !== 1 || (expectedRoot && roots[0] !== expectedRoot)) throw new GateInputError('unexpected-root', 'the history does not have the expected single root commit');
}

/** The part of an object-reader `entry` that a finding keeps: where the path is and which blob it holds, never the blob's bytes. */
export const findingEntry = ({ position, path, pathBytes, oid }) => ({ position, path, pathBytes, oid });

/**
 * Reads one commit from Git objects only. Returns { commit, tree, entries }; an entry is { position, pathBytes, path, mode,
 * kind, oid, size, problem, bytes } where `path` is null for a name that is not valid UTF-8, `problem` names why the blob
 * was not read, and a symlink's bytes are its link text. Throws GateInputError for an unknown commit, an empty tree, a
 * limit, a timeout, an interrupt or a malformed git reply.
 */
export async function readCommitObjects({ repo, commit, limits, signal = new AbortController().signal }) {
  const base = { repo, limits, signal, maxBytes: limits.maxListingBytes };
  const tree = await resolveTree(base, commit);
  const entries = parseListing(await git({ ...base, args: ['ls-tree', '-r', '-z', '--full-tree', '-l', tree] }), limits);
  const blobs = await readBlobs(base, entries);
  for (const entry of entries) if (!entry.problem) entry.bytes = blobs.get(entry.oid);
  return { commit, tree, entries };
}
