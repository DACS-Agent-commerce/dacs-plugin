// Local fetch double for the tests that run verify-buyer-archives.mjs.
// Loaded via NODE_OPTIONS=--import=file:///.../buyer-fetch-double.mjs?plan=<encoded>&log=<encoded>
// so it needs no extra environment variables and works through test-all.mjs's allowlist.
// Acts only when the resolved script path ends in /scripts/ci/verify-buyer-archives.mjs;
// every other Node process (such as sdk-input.mjs or npm) is untouched.
// Separate from test/lib/workflow-fixtures.mjs's withoutNetwork() because that preload refuses all
// requests with no plan, whereas this one serves planned files, streams, redirects and hangs.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { candidateArchiveName } from '../../scripts/ci/sdk-input.mjs';
import { makeTempDir } from './gate-fixtures.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const VERIFIER_SUFFIX = `${path.sep}scripts${path.sep}ci${path.sep}verify-buyer-archives.mjs`;

function isVerifierProcess() {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script).endsWith(VERIFIER_SUFFIX);
  } catch {
    return path.resolve(script).endsWith(VERIFIER_SUFFIX);
  }
}

function installFetchDouble() {
  const params = new URL(import.meta.url).searchParams;
  const planFile = params.get('plan');
  const logFile = params.get('log');
  if (!planFile || !logFile || !isVerifierProcess()) return;
  const plan = JSON.parse(readFileSync(planFile, 'utf8'));

  net.Socket.prototype.connect = () => {
    appendFileSync(logFile, 'socket\n');
    throw new Error('buyer fetch double forbids raw socket connections');
  };

  globalThis.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input.url;
    const parsed = new URL(raw);
    const key = `${parsed.origin}${parsed.pathname}`;
    appendFileSync(logFile, `${key}\n`);
    const entry = Object.hasOwn(plan, raw) ? plan[raw] : Object.hasOwn(plan, key) ? plan[key] : null;
    if (!entry) throw new Error(`unexpected URL in buyer fetch double: ${key}`);

    const signal = init.signal;
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });

    if (entry.delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, entry.delayMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }

    if (entry.kind === 'hang') {
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    if (entry.kind === 'status') {
      return new Response(null, { status: entry.status });
    }
    if (entry.kind === 'redirect') {
      const headers = new Headers();
      if (entry.location !== undefined) headers.set('location', entry.location);
      return new Response(null, { status: entry.status ?? 302, headers });
    }
    if (entry.kind === 'file') {
      const bytes = readFileSync(entry.file);
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    }
    if (entry.kind === 'truncated') {
      const bytes = readFileSync(entry.file);
      const cut = entry.cutBytes ?? Math.max(1, Math.floor(bytes.length / 2));
      return new Response(bytes.subarray(0, cut), { status: 200, headers: { 'content-length': String(bytes.length) } });
    }
    if (entry.kind === 'stream') {
      const endless = entry.endless === true;
      const total = endless ? Infinity : entry.bytes;
      const chunkSize = entry.chunkSize ?? 1024 * 1024;
      const throttleAfterBytes = entry.throttleAfterBytes ?? 257 * 1024 * 1024;
      const throttleMs = entry.throttleMs ?? 100;
      const chunk = Buffer.alloc(chunkSize);
      let sent = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          if (signal?.aborted) {
            controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            return;
          }
          if (!endless && sent >= total) {
            controller.close();
            return;
          }
          if (endless && sent >= throttleAfterBytes) {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, throttleMs);
              signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              }, { once: true });
            });
          }
          const next = endless ? chunkSize : Math.min(chunkSize, total - sent);
          sent += next;
          controller.enqueue(next === chunkSize ? chunk : chunk.subarray(0, next));
        },
      });
      return new Response(stream, { status: 200 });
    }
    throw new Error(`unknown fetch double action: ${entry.kind}`);
  };
}

installFetchDouble();

/** Builds a minimal POSIX/USTAR .tar.gz buffer from a { 'package/file': content } map. */
export function makeTgz(files) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512);
    header.write(name, 0, Math.min(name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/**
 * Creates valid .tgz files on disk for each { name, version } package, with core carrying ./wire and TP1_APPROVED_IDENTITY_RECORD.
 * `inside` maps a package name to the fields that the package.json in its archive holds instead; the digest is always that of the written file.
 */
export function makeBuyerArchiveBundle(packages, { inside = {}, coreWireTarget = './wire.js', coreWireText = 'export const TP1_APPROVED_IDENTITY_RECORD = Object.freeze({});\n', includeCoreWireFile = true } = {}) {
  const dir = makeTempDir('buyer-tgz');
  return packages.map(({ name, version }) => {
    const pkgJson = { name, version, ...(name === '@kynesyslabs/dacs' && coreWireTarget !== null ? { exports: { './wire': coreWireTarget } } : {}), ...inside[name] };
    const entries = { 'package/package.json': JSON.stringify(pkgJson) };
    if (name === '@kynesyslabs/dacs' && coreWireTarget && includeCoreWireFile) {
      entries[`package/${coreWireTarget.replace(/^\.\//, '')}`] = coreWireText;
    }
    const bytes = makeTgz(entries);
    const sha512 = createHash('sha512').update(bytes).digest('hex');
    const integrity = `sha512-${Buffer.from(sha512, 'hex').toString('base64')}`;
    const filename = candidateArchiveName({ name, version });
    const file = path.join(dir, filename);
    writeFileSync(file, bytes);
    return { name, version, integrity, sha512, filename, file, bytes };
  });
}

/** Returns the path of a new copy of `file` in which one byte in the middle differs. */
export function withOneByteChanged(file) {
  const bytes = readFileSync(file);
  bytes[bytes.length >> 1] ^= 1;
  const copy = path.join(makeTempDir('buyer-changed-byte'), path.basename(file));
  writeFileSync(copy, bytes, { mode: 0o600 });
  return copy;
}

/** Writes `plan` and returns { env, requests, planFile, logFile } for driving verify-buyer-archives.mjs offline. */
export function createFetchPlan(plan) {
  const dir = makeTempDir('buyer-fetch-plan');
  const planFile = path.join(dir, 'plan.json');
  const logFile = path.join(dir, 'requests.log');
  writeFileSync(planFile, JSON.stringify(plan));
  const preloadUrl = new URL(pathToFileURL(THIS_FILE).href);
  preloadUrl.searchParams.set('plan', planFile);
  preloadUrl.searchParams.set('log', logFile);
  return {
    planFile,
    logFile,
    env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${preloadUrl.href}`.trim() },
    requests: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []),
  };
}
