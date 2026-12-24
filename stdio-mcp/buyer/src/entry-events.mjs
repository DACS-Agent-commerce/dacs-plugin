/**
 * Wires every way the buyer's process is told to stop to one ordered shutdown: the end of `stdin`, a closed `transport`, SIGINT and SIGTERM.
 * It runs `close` first, then closes the transport, then calls `onDone`, each once and also after a failure. It never ends the process.
 * A failure sets the exit code to 1 and leaves one fixed line on stderr, without anything of the error.
 */
export function wireEntryShutdown({ stdin, transport, proc, close, onDone }) {
  const keptCallback = transport.onclose;
  let isTransportClosed = false, stored = null;

  async function closeInOrder() {
    const errors = [];
    try { await close(); } catch (error) { errors.push(error); }
    if (!isTransportClosed) {
      try { await transport.close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) proc.exitCode = 1;
    onDone();
    if (errors.length) throw errors[0];
  }

  /** Starts the shutdown, or returns the promise of the one that runs. `reason` says what started it; nothing depends on it. */
  function shutdown(_reason) {
    if (stored) return stored;
    let begin;
    stored = new Promise(resolve => { begin = resolve; });
    // An event has no caller that takes the rejection.
    stored.catch(() => { proc.stderr.write('Buyer shutdown failed\n'); });
    begin(closeInOrder());
    return stored;
  }

  transport.onclose = () => {
    if (isTransportClosed) return;
    isTransportClosed = true;
    keptCallback?.call(transport);
    shutdown('transport');
  };
  stdin.on('end', () => { shutdown('end'); });
  for (const signal of ['SIGINT', 'SIGTERM']) proc.on(signal, () => { shutdown(signal); });
  return { shutdown };
}
