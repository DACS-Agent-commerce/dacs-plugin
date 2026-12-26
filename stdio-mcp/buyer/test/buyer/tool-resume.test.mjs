import test from 'node:test';
import { checkPurchase } from '../helpers/purchase-tools-run.mjs';

test('a continued purchase pays once and its tool answers contain no approval details', t => checkPurchase(t, 'resume'));
