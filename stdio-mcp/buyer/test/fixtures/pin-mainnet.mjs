// The client's wire module with a record of a network that is not the approved testnet.
import {TP1_APPROVED_IDENTITY_RECORD as approved} from '@kynesyslabs/dacs/wire';

export * from '@kynesyslabs/dacs/wire';
const name = 'dacs-demos-mainnet-identity/2026-10-21';
export const TP1_APPROVED_IDENTITY_RECORD = Object.freeze({...approved, recordId: name, network: 'demos-mainnet', chainIdentity: 'a1'.repeat(32), pinVersion: name});
