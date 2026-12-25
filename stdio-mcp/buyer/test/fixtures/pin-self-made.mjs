// The client's wire module with a well-formed testnet record that nobody approved.
import {TP1_APPROVED_IDENTITY_RECORD as approved} from '@kynesyslabs/dacs/wire';

export * from '@kynesyslabs/dacs/wire';
export const TP1_APPROVED_IDENTITY_RECORD = Object.freeze({...approved, chainIdentity: 'b2'.repeat(32),
  provenance: Object.freeze({...approved.provenance, documentation: 'A note of the test.'})});
