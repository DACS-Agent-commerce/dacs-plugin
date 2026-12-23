// Reads the public address of a version-1 keystore. It takes no passphrase and looks at nothing encrypted. The address is only
// informational: the SDK compares it with the decrypted one before any use of the key.
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync} from 'node:fs';
import {normalizeDemosAddress, OperationError} from '@kynesyslabs/dacs-client';

const MAX_BYTES = 65_536;
const requireThat = condition => { if (!condition) throw new TypeError(); };
const requireSmallFile = stat => requireThat(stat.isFile() && stat.size <= MAX_BYTES);

function readText(path) {
  // Checked before the open too, because opening a pipe would wait for a writer.
  requireSmallFile(lstatSync(path));
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    requireSmallFile(fstatSync(file));
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0, read;
    while ((read = readSync(file, bytes, length, bytes.length - length, null)) > 0) length += read;
    requireThat(length <= MAX_BYTES);
    return bytes.toString('utf8', 0, length);
  } finally { closeSync(file); }
}

/** Return the normalized public address of the keystore at its real path. Anything else throws keystore_address_unavailable. */
export function readKeystoreAddress(keystorePath) {
  try {
    requireThat(typeof keystorePath === 'string' && keystorePath);
    const {version, address} = JSON.parse(readText(keystorePath));
    requireThat(version === 1);
    return normalizeDemosAddress(address);
  } catch { throw new OperationError('keystore_address_unavailable', 'The keystore file shows no public address. See the buyer guide.'); }
}
