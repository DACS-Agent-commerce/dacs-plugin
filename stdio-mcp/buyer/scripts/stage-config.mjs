// Copies into the buyer package every built stdio file that a buyer source file imports,
// and what those files import in turn. The list is read from the imports.
import {mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const source = new URL('../../dist/', import.meta.url);
const destination = new URL('../dist/', import.meta.url);
const modules = new URL('../src/', import.meta.url);
const imports = /\b(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g;

const found = new Map(), pending = [];
let built = modules;
function follow(text, importer) {
  for (const [, specifier] of text.matchAll(imports)) {
    const staged = new URL(specifier, importer).href;
    if (!staged.startsWith(destination.href) || found.has(staged)) continue;
    built = new URL(staged.slice(destination.href.length), source);
    if (!statSync(built).isFile()) throw new Error('expected a regular file');
    const bytes = readFileSync(built);
    found.set(staged, bytes);
    follow(bytes.toString(), staged);
  }
}

try {
  for (const name of readdirSync(modules)) follow(readFileSync(new URL(name, modules), 'utf8'), new URL(name, modules));
  // Nothing is replaced until every file has been read and written beside its target.
  for (const [staged, bytes] of found) {
    built = new URL(staged.slice(destination.href.length), source);
    mkdirSync(new URL('.', staged), {recursive: true});
    pending.push([new URL(staged + '.' + process.pid + '.tmp'), new URL(staged)]);
    writeFileSync(pending.at(-1)[0], bytes);
  }
  for (const [written, staged] of pending) renameSync(written, staged);
} catch (error) {
  for (const [written] of pending) rmSync(written, {force: true});
  console.error('Cannot stage', fileURLToPath(built), error.message);
  process.exitCode = 1;
}
