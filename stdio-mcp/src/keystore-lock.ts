/** The lock both servers take before they use a keystore's key: `<real path of the keystore>.purchase-lock`. */
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ownKeystoreLock, walletInUse } from './config.js';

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

/** Makes and saves the lock file, or throws before anything is signed. */
function take(keystorePath: string): { path: string; content: string } {
  let path: string;
  try {
    path = `${realpathSync(keystorePath)}.purchase-lock`;
  } catch (cause) {
    throw new Error(`cannot resolve the keystore path (${reason(cause)}); nothing was signed`, { cause });
  }
  // The pid is a hint for the person who looks at the file. It never decides whether the lock still holds.
  const content = JSON.stringify({ server: 'demos-mcp', since: new Date().toISOString(), pid: process.pid, token: randomUUID() });
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (cause) {
    if (reason(cause) === 'EEXIST') throw new Error(walletInUse(path), { cause });
    if (['EACCES', 'EPERM', 'EROFS'].includes(reason(cause))) throw new Error('The folder of the keystore must be writable for the wallet lock; nothing was signed.', { cause });
    throw cause;
  }
  const { ino } = fstatSync(fd);
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      syncAndClose(fd);
    }
    syncAndClose(openSync(dirname(path), 'r'));
  } catch (cause) {
    try {
      // Its content may be incomplete, so this call knows its file by the inode.
      if (lstatSync(path).ino === ino) remove(path);
    } catch {
      /* the file stays and both servers refuse; the error below names it */
    }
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
    return `The wallet lock ${path} could not be given back (${reason(e)}). While that file exists, no server signs with this wallet. Stop both servers, check on the chain whether the last payment went out, then remove it.`;
  }
}

/**
 * Runs `work` while this call holds the keystore's lock, and gives the lock back however `work` ends.
 * Refuses at once, with `work` not started, when the lock is taken or cannot be made. Without a keystore no other server shares the key.
 * A lock that was not given back never hides what `work` did: it is `lock_warning` on the result, or the end of the error's message.
 */
export async function withKeystoreLock<T extends object>(keystorePath: string | undefined, work: () => Promise<T>): Promise<T & { lock_warning?: string }> {
  if (!keystorePath) return work();
  const own = take(keystorePath);
  let result: T;
  try {
    result = await ownKeystoreLock.run(own, work);
  } catch (e) {
    const warning = giveBack(own);
    if (warning === null) throw e;
    throw new Error(`${e instanceof Error ? e.message : String(e)}. ${warning}`, { cause: e });
  }
  const warning = giveBack(own);
  return warning === null ? result : { ...result, lock_warning: warning };
}
