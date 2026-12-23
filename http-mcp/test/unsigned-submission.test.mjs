import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError } from '@kynesyslabs/dacs-client';
import { rethrowUnsignedSubmission } from './helpers/unsigned-submission.mjs';

test("the client's refusal of an Agreement submission with no saved signature is rethrown as one fixed line with the refusal as its cause, and every other failure is rethrown unchanged", () => {
  const code = 'invalid_state', message = 'sign the Agreement first';
  const refusal = new OperationError(code, message);
  assert.throws(() => rethrowUnsignedSubmission(refusal), error => error.cause === refusal &&
    error.message === 'invalid_state: sign the Agreement first from @kynesyslabs/dacs-client@0.1.0-alpha.2');
  for (const other of [
    new OperationError('different', message), new OperationError(code, message + ' again'),
    new OperationError(code, message, {}), new OperationError(code, message, undefined, { cause: refusal }),
    Object.assign(new Error(message), { code }), undefined,
  ]) {
    assert.throws(() => rethrowUnsignedSubmission(other), error => error === other);
  }
});
