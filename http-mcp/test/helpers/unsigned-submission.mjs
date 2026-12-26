import { OperationError } from '@kynesyslabs/dacs-client';

/** Throws the unsigned Agreement refusal with its client version, or rethrows any other error unchanged. */
export function rethrowUnsignedSubmission(error) {
  if (error instanceof OperationError && error.code === 'invalid_state' &&
      error.message === 'sign the Agreement first' && error.cause === undefined && error.details === undefined) {
    throw new Error('invalid_state: sign the Agreement first from @kynesyslabs/dacs-client@0.1.0-alpha.2', { cause: error });
  }
  throw error;
}
