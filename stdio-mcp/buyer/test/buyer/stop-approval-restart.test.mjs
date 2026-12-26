import { test } from 'node:test';
import { checkRestart } from '../helpers/stop-restart.mjs';

for (const [cut, name] of [
  ['approval', 'a saved approval without a handout stays held when the clock moves back'],
  ['decision', 'a page decision that was stopped before use gives no authority on restart'],
]) test(name, t => checkRestart(t, cut));
