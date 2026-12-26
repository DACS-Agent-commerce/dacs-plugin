import {lstatSync, realpathSync} from 'node:fs';
import {dirname, isAbsolute, join, sep} from 'node:path';
import {bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {STDIO_PURCHASE_ACTIVATION} from './activation.mjs';

// Any directory entry counts, including a dangling symlink. Never open the marker.
function stoppedAt(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

/**
 * Return synchronous checks that read the stop paths afresh and stop on read errors.
 * A local stop takes precedence over the purchase hold. An open check has no reason. The files next to the key are looked for in the folder
 * that `keystorePath` led to at the start, or `startedPath` where the caller resolved it itself, and in the one that it leads to now.
 */
export function createGuards(options) {
  const keysOf = path => dirname(realpathSync(path));
  let started = null;
  try { started = keysOf(options.startedPath ?? options.keystorePath); } catch { /* Without it every check says stopped. */ }
  function stopCheck() {
    try {
      if (!options || typeof options !== 'object') return true;
      const {stateDir, keystorePath} = options;
      if (typeof stateDir !== 'string' || !isAbsolute(stateDir) ||
          typeof keystorePath !== 'string' || !keystorePath) return true;
      // A trailing separator would make lstat follow a final symlink.
      const directory = stateDir.replace(/\/+$/, '') || sep;
      if (!lstatSync(directory).isDirectory()) return true;
      const keys = keysOf(keystorePath);
      return started === null || stoppedAt(directory + sep + 'KILL') || stoppedAt(directory + sep + 'STOP') ||
        [started, keys].some(folder => stoppedAt(join(folder, 'KILL')) || stoppedAt(join(folder, 'STOP')));
    } catch {
      return true;
    }
  }

  function effectsStoppedReason() {
    if (stopCheck()) return 'kill';
    return STDIO_PURCHASE_ACTIVATION === 'testnet-tp1' ? null : 'plugin_held';
  }

  return {stopCheck, effectsStopped: () => effectsStoppedReason() !== null, effectsStoppedReason};
}

/**
 * Resolve the SDK's approved testnet binding. Reject extra options before any
 * authority read and propagate the SDK's binding errors unchanged.
 */
export async function bindStdioTestnet(options) {
  if (!options || typeof options !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(options)) ||
      Reflect.ownKeys(options).some(key => key !== 'local' && key !== 'readAuthority')) {
    throw new TypeError('binding_options_invalid');
  }
  const {local, readAuthority} = options;
  return bindTp1Profile({record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority});
}
