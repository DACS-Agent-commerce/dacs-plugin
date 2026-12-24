// The installed client with a fee limit that a test can change. Every other export is the client's own.
import {PAID_WRITE_FEE_CEILING_OS as installed} from '@kynesyslabs/dacs-client';

export * from '@kynesyslabs/dacs-client';
export let PAID_WRITE_FEE_CEILING_OS = installed;
/** Changes the export for every module that imports it, because an import follows its binding. */
export function setPaidWriteFeeCeiling(value) { PAID_WRITE_FEE_CEILING_OS = value; }
