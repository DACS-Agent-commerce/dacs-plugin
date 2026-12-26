import test from 'node:test';
import { checkPurchase } from '../helpers/purchase-tools-run.mjs';

test("buy, resume and status results, their refusals and all captured output carry neither the readers.token value nor the client's approvalUrl, on success and on refusal", t => checkPurchase(t, 'repeat'));
