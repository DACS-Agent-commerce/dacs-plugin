import test from 'node:test';
import { checkPurchase } from '../helpers/purchase-tools-run.mjs';

test('the held client closes a declined handoff while the status tool reads the saved cancellation', t => checkPurchase(t, 'decline'));
