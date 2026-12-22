import {copyFileSync, mkdirSync, renameSync, rmSync, statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const source = new URL('../../dist/', import.meta.url);
const destination = new URL('../dist/', import.meta.url);

for (const name of ['storage_tx.js']) {
  const built = new URL(name, source);
  const staged = new URL(name, destination);
  const pending = new URL(name + '.' + process.pid + '.tmp', destination);
  try {
    if (!statSync(built).isFile()) throw new Error('expected a regular file');
    mkdirSync(destination, {recursive: true});
    copyFileSync(built, pending);
    renameSync(pending, staged);
  } catch (error) {
    rmSync(pending, {force: true});
    console.error('Cannot stage', fileURLToPath(built), error.message);
    process.exitCode = 1;
    break;
  }
}
