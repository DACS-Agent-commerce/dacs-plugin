// The first process ends at the durable payment claim or at the boundary before the wallet result is recorded.
// A reader can also hold the journal while another process continues the same purchase.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPayWorld, START } from './pay-world.mjs';

const [home, when, purchaseId] = process.argv.slice(2);
const world = await createPayWorld({ after() {}, mock: { method(obj, name, fn) { obj[name] = fn; } } },
  { home, startAt: purchaseId ? START + 120_000 : START });
try {
  if (purchaseId) {
    world.on('reconciliation.recheckPayments', async read => {
      await new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(timer);
          process.off('disconnect', disconnected);
          process.off('message', released);
          if (error) reject(error);
          else resolve();
        };
        const disconnected = () => finish(new Error('reader disconnected')), released = () => finish();
        const timer = setTimeout(disconnected, 60_000);
        process.once('disconnect', disconnected);
        process.once('message', released);
        process.send('locked');
      });
      return read();
    });
    world.on('service.protocolRecheck', () => { throw new Error('no answer'); });
    const answer = await world.buyer.resume({ purchaseId });
    process.send({ outcome: answer.outcome.class, reads: world.count('reconciliation.run'), effects: world.effects() });
  } else {
    const { id } = await world.startAnchored(), before = world.effects();
    let revision;
    const finish = () => {
      const now = world.effects();
      writeFileSync(join(home, 'payment.json'), JSON.stringify({ id, revision, pages: now.pages - before.pages,
        proofs: world.argsOf('wallet.request').slice(before.messages).filter(([request]) => request.method === 'sign').length,
        signatures: now.signatures - before.signatures, broadcasts: now.broadcasts - before.broadcasts }), { mode: 0o600 });
      process.kill(process.pid, 'SIGKILL');
    };
    world.on('guard.claimPreparedWrite', async claim => {
      const result = await claim();
      revision = result.revision;
      if (when === 'claim') finish();
      return result;
    });
    world.on('service.reportWalletResult', finish);
    const result = await world.buyer.resume({ purchaseId: id });
    throw new Error('payment stopped at ' + result.outcome.code);
  }
} finally {
  await world.close();
  if (process.connected) process.disconnect();
}
