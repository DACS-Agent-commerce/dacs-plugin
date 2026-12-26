// The other process of a race over one app database: the production relay admission and closing action on a connection of its
// own. Started by payment-close-race.test.mjs with the database path and a fixed time. Each line it reads is one command, and
// each line it writes one answer. Both are synchronous, so a pause stops the process where it is, also inside a transaction,
// until the line `go` comes. A pause with `kill` ends the process there, as a crash would.
import { readSync, writeSync } from 'node:fs';
import * as client from '@kynesyslabs/dacs-client';
import { openDatabase, transaction } from '../../src/store/database.mjs';
import { createRelayAccess, RELAY_PHASES } from '../../src/wallet/relay-access.mjs';
import { createSignedRelayAdmission } from '../../src/wallet/signed-relay-admission.mjs';
import { emptyJournalOf } from './empty-journal.mjs';
import { closeParts } from './payment-close-world.mjs';

const [, , path, at] = process.argv, time = () => Number(at), db = openDatabase(path);
const say = value => writeSync(1, JSON.stringify(value) + '\n');
// Waits for the next line, however long it takes. The input pipe answers EAGAIN while it is empty.
const idle = new Int32Array(new SharedArrayBuffer(4));
function hear() {
  const byte = Buffer.alloc(1);
  let line = '';
  for (;;) {
    let count;
    try { count = readSync(0, byte, 0, 1, null); }
    catch (error) {
      if (error.code !== 'EAGAIN') throw error;
      Atomics.wait(idle, 0, 0, 2);
      continue;
    }
    if (count === 0) return process.exit(0);
    if (byte[0] === 10) return line;
    line += byte.toString('latin1');
  }
}

let pause = null;
function step(name) {
  if (pause?.on !== name || --pause.nth > 0) return;
  const { kill } = pause;
  pause = null;
  say({ paused: name });
  if (kill) process.kill(process.pid, 'SIGKILL');
  while (hear() !== 'go') { /* only this line ends the pause */ }
}
// The steps inside a transaction: right after a write of the lease or the close, and after the close's delete, on this connection alone.
const prepare = db.prepare.bind(db), written = [[/^UPDATE signed_relay_grants SET (expires_at|lease_hash)=/, 'grant written'], [/^DELETE FROM relay_capabilities WHERE capability_hash=\? AND/, 'capability deleted']];
db.prepare = (sql) => {
  const statement = prepare(sql), [, name] = written.find(([pattern]) => pattern.test(sql)) ?? [];
  return name ? { run(...values) { const result = statement.run(...values); step(name); return result; } } : statement;
};

const parts = closeParts(db, { now: time }), { accounts, signedLane, ops, closePayment, status } = parts, relayAccess = createRelayAccess({ db, now: time });
// The admission asks for the time once in its first live check, then for the request's authentication, and only then opens its transaction.
const admission = createSignedRelayAdmission({ db, relayAccess, accounts, delivery: { effectAuthority: () => ({ ok: false }), events: () => [] }, signedLane, registeredNativeTransport: {}, journalOf: emptyJournalOf,
  currentBinding: () => ({ current: false }), stopped: () => false, clientNamespace: client, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, now: () => { step('time read'); return time(); } });
let access;
const commands = {
  admit({ capability, wallet }) {
    access = relayAccess.admit({ presented: capability, wallet, phase: 'bind' });
    return access.recheck();
  },
  request: ({ request }) => admission.admitBinding({ access, ...request }).phase,
  lease({ leaseId }) { admission.recordLease({ access, leaseId }); return 'leased'; },
  mint: ({ operationId }) => transaction(db, () => { const relay = relayAccess.mint({ operationId, phases: RELAY_PHASES }); admission.grantPayment({ operationId, relay, proof: admission.preparePaymentGrant({ operationId }) }); return 'granted'; }),
  mintAlone({ operationId }) { relayAccess.mint({ operationId, phases: RELAY_PHASES }); return 'minted'; },
  close({ input }) { const answer = closePayment(input); step('closed'); return answer; },
  finish: ({ input }) => transaction(db, () => {
    const id = input.operationId;
    closePayment({ ...input, step: 'finish' });
    ops.record(id, 'payment_close_checked', {});
    step('marked');
    ops.transition(id, status(id), 'cancelled', { data: {} });
    step('ended');
    return 'cancelled';
  }),
  sql({ text }) { db.exec(text); return 'written'; },
};
say({ answer: 'ready' });
for (;;) {
  const { command, pause: wanted, ...input } = JSON.parse(hear());
  pause = wanted ? { nth: 1, ...wanted } : null;
  try { say({ answer: commands[command](input) }); }
  catch (error) { say({ error: error.code ?? error.name, message: String(error.message) }); }
}
