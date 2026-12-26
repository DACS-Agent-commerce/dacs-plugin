import test from 'node:test';
import { checkIssued } from '../helpers/resume-issued.mjs';

test('a continued payment claimed before restart is read under one journal owner', t => checkIssued(t, 'claim'));
