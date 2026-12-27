// The same closed set of reasons applies to every challenge refusal after approval.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

let template;
for (const cancelled of [true, false]) {
  for (const [kind, code] of [['path', '/example/mock-location'], ['message', 'password=mock-value'], ['identifier', 'example_unknown_reason']]) {
    test(`Pay uses a fixed reason for an unrecognized ${kind} when cancellation ${cancelled ? 'completes' : 'is unavailable'}`, async t => {
      const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
      world.on('service.issueApprovalChallenge', () => { throw Object.assign(new Error('refused'), { code }); });
      if (!cancelled) world.on('service.cancel', () => { throw new Error('unavailable'); });
      const log = [];
      const streams = [process.stdout, process.stderr].map(stream => t.mock.method(stream, 'write'));
      const result = await world.pay(anchored);
      for (const stream of streams) {
        for (const { arguments: [chunk] } of stream.mock.calls) log.push(String(chunk));
        stream.mock.restore();
      }
      assert.equal(world.count('service.cancel'), 1);
      assert.equal(world.readers.operation(anchored.id).status, cancelled ? 'cancelled' : 'awaiting_approval');
      assert.equal(JSON.stringify(result).includes(code), false);
      assert.equal(readFileSync(world.journalFile, 'utf8').includes(code), false);
      assert.equal(JSON.stringify(world.readers.history(anchored.id)).includes(code), false);
      assert.equal(log.join('').includes(code), false);
      if (cancelled) assert.equal(result.value.outcome.cause, 'buyer_operation_refused');
    });
  }
}
