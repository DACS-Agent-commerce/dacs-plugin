// End the process after the journal saved the move and before the ledger takes its first stage.
import { createPayWorld } from './pay-world.mjs';

const [home, time] = process.argv.slice(2);
const world = await createPayWorld({ after() {}, mock: { method(obj, name, fn) { obj[name] = fn; } } }, {
  home, startAt: Number(time),
  answer(page, buyer) {
    if (page.kind === 'pay-approval') buyer.advance(180_000);
    return 'approve';
  },
});
world.ledger.rollover = () => process.kill(process.pid, 'SIGKILL');
const answer = await world.buy();
await world.close();
throw new Error('the ledger move was not reached: ' + (answer.code ?? answer.value?.outcome.code));
