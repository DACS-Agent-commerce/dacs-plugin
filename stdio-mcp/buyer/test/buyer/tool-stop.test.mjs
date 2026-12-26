import test from 'node:test';
import { checkPurchase } from '../helpers/purchase-tools-run.mjs';

test('a stop check on continuation holds the order and gives the cause without approval details', t => checkPurchase(t, 'stop'));
