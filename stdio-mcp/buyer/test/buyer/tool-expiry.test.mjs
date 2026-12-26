import test from 'node:test';
import { checkPurchase } from '../helpers/purchase-tools-run.mjs';

test('continuing an unconfirmed payment at handoff expiry shows the hold without approval details', t => checkPurchase(t, 'expiry'));
