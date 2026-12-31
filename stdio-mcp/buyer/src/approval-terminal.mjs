import * as fs from 'node:fs';

function unavailable(cause) {
  const code = 'approval_terminal_unavailable';
  return Object.assign(new Error(code, { cause }), { code });
}

/** Acquires a controlling terminal lease. Failed I/O throws approval_terminal_unavailable. */
export function createApprovalTerminal({ openSync = fs.openSync, writeSync = fs.writeSync, closeSync = fs.closeSync } = {}) {
  return {
    acquire() {
      let fd;
      try {
        fd = openSync('/dev/tty', 'w');
      } catch (cause) {
        throw unavailable(cause);
      }
      let closed = false;
      return {
        write(text) {
          if (closed) throw unavailable();
          let written;
          try {
            written = writeSync(fd, text);
          } catch (cause) {
            throw unavailable(cause);
          }
          if (written !== Buffer.byteLength(text)) throw unavailable();
        },
        close() {
          if (closed) return;
          closed = true;
          try {
            closeSync(fd);
          } catch (cause) {
            throw unavailable(cause);
          }
        },
      };
    },
  };
}

/** Deliver an inert link before activation. Reject failed writes and revoke on disconnect. */
export async function withApprovalTerminal(terminal, request) {
  const lease = terminal.acquire();
  const { signal } = request;
  let hold;
  const cancel = () => hold.cancel();
  try {
    signal.throwIfAborted();
    hold = await request();
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', cancel, { once: true });
      lease.write(`\n${hold.url}\n`);
      signal.throwIfAborted();
      hold.activate();
    } catch (error) {
      cancel();
      throw error;
    }
    const decision = await hold.decision;
    signal.throwIfAborted();
    return decision;
  } finally {
    signal.removeEventListener('abort', cancel);
    lease.close();
  }
}
