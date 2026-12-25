/** The lock both servers take before they buy or send: `<real path of the keystore>.purchase-lock`. */
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { keystoreLinked, ownKeystoreLock, walletInUse } from './config.js';

const reason = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

function syncAndClose(fd: number): void {
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function remove(path: string): void {
  unlinkSync(path);
  syncAndClose(openSync(dirname(path), 'r'));
}

/** Removes the file after a failed save if `isOwn` says so. If not, or if that can't be told, it stays and both servers refuse; the caller's error names it. */
function removeIf(path: string, isOwn: () => boolean): void {
  try {
    if (isOwn()) remove(path);
  } catch {
    /* see above */
  }
}

/** Whether the keystore has exactly one hard link. Without a clear answer it has not. */
function hasOneName(keystore: string): boolean {
  try {
    return statSync(keystore).nlink === 1;
  } catch {
    return false;
  }
}

/** Makes and saves the lock file, or throws before anything is signed. */
function take(keystorePath: string): { path: string; content: string } {
  let keystore: string;
  try {
    keystore = realpathSync(keystorePath);
  } catch (cause) {
    throw new Error(`cannot resolve the keystore path (${reason(cause)}); nothing was signed`, { cause });
  }
  if (!hasOneName(keystore)) throw new Error(keystoreLinked(keystore));
  const path = `${keystore}.purchase-lock`;
  // The pid is a hint for the person who looks at the file. It never decides whether the lock still holds.
  const content = JSON.stringify({ server: 'demos-mcp', since: new Date().toISOString(), pid: process.pid, token: randomUUID() });
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (cause) {
    const code = reason(cause);
    if (code === 'EEXIST') throw new Error(walletInUse(path), { cause });
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
      throw new Error(`the folder of the keystore must be writable for the wallet lock ${path} (${code}); nothing was signed`, { cause });
    }
    throw cause;
  }
  const { ino } = fstatSync(fd);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } catch (cause) {
      // Its content may be incomplete, so this call knows its file by the inode. No other file can have that while this one is open.
      removeIf(path, () => lstatSync(path).ino === ino);
      throw cause;
    } finally {
      closeSync(fd);
    }
    syncAndClose(openSync(dirname(path), 'r'));
  } catch (cause) {
    // The file is closed, so another server's new lock can have its inode. Only the content tells them apart now.
    removeIf(path, () => readFileSync(path, 'utf8') === content);
    throw new Error(`could not save the wallet lock ${path} (${reason(cause)}); nothing was signed`, { cause });
  }
  return { path, content };
}

/** Removes the lock file if it is still the one this call made. Otherwise returns what a person must know. */
function giveBack({ path, content }: { path: string; content: string }): string | null {
  try {
    if (readFileSync(path, 'utf8') !== content) return `The wallet lock ${path} was replaced while this call held it. It was left alone: another server may be using this wallet.`;
    remove(path);
    return null;
  } catch (e) {
    if (reason(e) === 'ENOENT') return `The wallet lock ${path} was removed while this call ran, so another server may have used this wallet. Before anything else, check on the chain whether the last payment went out.`;
    return `The wallet lock ${path} could not be given back (${reason(e)}). While that file exists, no server signs with this wallet. Stop both servers, check on the chain whether the last payment went out, then remove it.`;
  }
}

/** `work` failed and its lock was not given back either. Both parts stay apart, so that the answer can check each by itself. */
export class LockNotReturnedError extends Error {
  constructor(readonly failure: unknown, readonly lockWarning: string) {
    super(`${failure instanceof Error ? failure.message : String(failure)}. ${lockWarning}`, { cause: failure });
    this.name = 'LockNotReturnedError';
  }
}

/**
 * Runs `work` while this call holds the keystore's lock, and gives the lock back however `work` ends.
 * Refuses at once, with `work` not started, when the lock is taken or cannot be made. Without a keystore no other server shares the key.
 * A lock that was not given back never hides what `work` did: it is `lock_warning` on the result, or a LockNotReturnedError with the reason in it.
 */
export async function withKeystoreLock<T extends object>(keystorePath: string | undefined, work: () => Promise<T>): Promise<T & { lock_warning?: string }> {
  if (!keystorePath) return work();
  const own = take(keystorePath);
  let result: T;
  try {
    result = await ownKeystoreLock.run(own, work);
  } catch (e) {
    const warning = giveBack(own);
    throw warning === null ? e : new LockNotReturnedError(e, warning);
  }
  const warning = giveBack(own);
  return warning === null ? result : { ...result, lock_warning: warning };
}
