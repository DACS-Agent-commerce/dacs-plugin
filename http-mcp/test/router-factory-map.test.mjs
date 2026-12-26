// The map of router factories that createApp takes: a plain map also without a prototype, and no key beside the three, of any kind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { switchOnHarness } from './helpers/switch-on-world.mjs';

const start = (t, routerFactories) => switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { routerFactories } });

test('createApp takes a router factory map without a prototype and refuses one with a symbol key', async (t) => {
  const built = [], note = (name, factory) => (options) => { built.push(name); return factory(options); };
  const map = Object.assign(Object.create(null), { portal: note('portal', createPortalRouter), agreementCreate: note('agreementCreate', createAgreementCreateRouter), evidence: note('evidence', createAgreementCreateEvidenceRouter) });
  await assert.rejects(start(t, { ...map, [Symbol('TEST')]: () => {} }), { name: 'TypeError', message: /; Symbol\(TEST\) is missing, not a function or unknown$/ });
  assert.deepEqual(built, []);
  await start(t, map);
  assert.deepEqual(built.sort(), ['agreementCreate', 'evidence', 'portal']);
});
