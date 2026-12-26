import { test } from 'node:test';
import { checkRestart } from '../helpers/stop-restart.mjs';

for (const [cut, name] of [
  ['order', 'an order stopped after dispatch keeps its seller suspension across a hold and restart'],
  ['payment', 'a dispatched payment with no readable answer stays unknown on restart'],
]) test(name, t => checkRestart(t, cut));
