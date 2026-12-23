import {demToOs, osToDem} from '../../dist/amount.js';
/** The fee ceiling displayed in simulated approvals. */
export const FEE_CEILING_DEM = '0.3';
const os = demToOs(FEE_CEILING_DEM);
if (os <= 0n || osToDem(os) !== FEE_CEILING_DEM) throw Error('fee_ceiling_refused');
/** The same simulated fee in base units for the budget check. */
export const FEE_CEILING_OS = os.toString();
