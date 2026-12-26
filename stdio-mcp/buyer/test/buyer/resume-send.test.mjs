import test from 'node:test';
import { checkIssued } from '../helpers/resume-issued.mjs';

test('a continued payment sent before restart is settled from the saved transfer once', t => checkIssued(t, 'send'));
