import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockedClosure, readCandidate } from '../../http-mcp/scripts/candidate-archives.mjs';
import { writeDiagnostic } from '../public-gate/redact.mjs';
import { candidateArchiveName, MAX_ARCHIVE_BYTES } from './sdk-input.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sdk = ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node'];

function verify(bytes, integrity) {
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== integrity) throw new Error('archive integrity mismatch');
}

function checkFile(file, integrity) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) throw new Error('archive limit');
  verify(readFileSync(file), integrity);
}

async function download(url, { signal, fetchImpl }) {
  if (new URL(url).origin !== 'https://registry.npmjs.org') throw new Error('expected public-registry archive');
  const response = await fetchImpl(url, { redirect: 'error', signal });
  if (response.status !== 200) throw new Error('archive download failed');
  if (Number(response.headers.get('content-length')) > MAX_ARCHIVE_BYTES) throw new Error('archive limit');
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_ARCHIVE_BYTES) throw new Error('archive limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function prepareCandidate({ dir, source, lock, fetchImpl = fetch, signal = AbortSignal.timeout(600_000) }) {
  signal.throwIfAborted();
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }).trim();
  if (sourceCommit !== lock.dacsSdkSourceCommit) throw new Error('checkout differs from lock');
  const archives = sdk.map(name => {
    const { version, integrity } = lock.packages['node_modules/' + name];
    const filename = candidateArchiveName({ name, version });
    checkFile(join(dir, filename), integrity);
    return { package: name, version, filename, integrity };
  });
  writeFileSync(join(dir, 'MANIFEST.json'), JSON.stringify({ sourceCommit, archives }) + '\n', { flag: 'wx' });
  const closure = lockedClosure(lock, readCandidate(dir, root));
  const addresses = new Map();
  for (const [key, record] of Object.entries(lock.packages)) {
    if (key && !record.dev && !record.optional && !record.devOptional) {
      addresses.set((record.name ?? key.split('node_modules/').at(-1)) + '@' + record.version, record.resolved);
    }
  }
  for (const [id, { filename, integrity }] of closure) {
    signal.throwIfAborted();
    if (filename.includes('/') || filename.includes('\\')) throw new Error('invalid archive filename');
    const file = join(dir, filename);
    if (!existsSync(file)) {
      const bytes = await download(addresses.get(id), { signal, fetchImpl });
      verify(bytes, integrity);
      writeFileSync(file, bytes, { flag: 'wx' });
    }
    checkFile(file, integrity);
  }
  signal.throwIfAborted();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [dir, source] = process.argv.slice(2);
    if (!dir || !source) throw new Error('expected archive and source directories');
    await prepareCandidate({ dir, source, lock: JSON.parse(readFileSync(join(root, 'http-mcp/package-lock.json'))) });
  } catch {
    await writeDiagnostic('sdk-input-unavailable', 'sdk-input.stderr');
    process.exitCode = 1;
  }
}
