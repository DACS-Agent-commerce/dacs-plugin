import test from 'node:test';
import { checkPurchase } from '../helpers/purchase-tools-run.mjs';

test('a repeated dacs_buy checks the saved purchase during approval and after settlement without repeating purchase effects', t => checkPurchase(t, 'repeat-reads'));
