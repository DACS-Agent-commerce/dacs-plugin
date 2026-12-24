// The fee limits of one step of a purchase, in OS. They come from the installed client: its limit for the whole purchase and, for a payment,
// what the saved Agreement left of it. Nothing is kept between two calls, the price is part of no limit, and there is no default.
import {PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs} from '@kynesyslabs/dacs-client';
import {OS_PER_DEM} from '../dist/amount.js';

// The owner's limit for the network costs of both writes together. The installed value is compared with it, and only that one is returned.
const OWNER_FEE_LIMIT_OS = 18n * OS_PER_DEM;
const STAGES = ['anchor', 'payment'], INVALID = 'purchase_composition_invalid';
/** The refusal of one member. It names the member and not its value. */
const invalid = field => Object.assign(new Error(INVALID), {code: INVALID, details: Object.freeze({field})});

/** The installed fee limit of a whole purchase. Throws purchase_composition_invalid for any value but exactly the owner's limit. */
export function networkFeeCeilingOs() {
  const installed = PAID_WRITE_FEE_CEILING_OS;
  if (typeof installed !== 'string' || !/^[1-9][0-9]*$/.test(installed) || BigInt(installed) !== OWNER_FEE_LIMIT_OS) throw invalid('feeCeilingOs');
  return installed;
}

/**
 * The frozen `{sessionCeilingOs, passCeilingOs}` of a step `{stages, priceOs, operation}`, both equal. A step that pays gets what the signed
 * CREATE of the saved purchase `operation` left. It needs a positive bigint price, which is only checked. Any other step gets the whole limit,
 * and its price and purchase are not read. Throws purchase_composition_invalid with `details.field`, or the client's own write-fee-cap when
 * the signed CREATE is missing, changed or unreadable. The caller checks `networkFeeCeilingOs()` before building the purchase factory, relies
 * on the step opener to validate returned limits, and passes the client's smaller CREATE limit to `runStep` for an anchor pass instead of
 * `passCeilingOs`.
 */
export function stepFeeCeilings(step) {
  const stages = Array.isArray(step?.stages) ? [...step.stages] : [undefined];
  if (!stages.every(stage => STAGES.includes(stage)) || new Set(stages).size !== stages.length) throw invalid('stages');
  const both = limit => Object.freeze({sessionCeilingOs: limit, passCeilingOs: limit});
  if (!stages.includes('payment')) return both(networkFeeCeilingOs());
  const {priceOs, operation} = step;
  if (typeof priceOs !== 'bigint' || priceOs <= 0n) throw invalid('priceOs');
  return both(paymentFeeCeilingOs(operation, networkFeeCeilingOs()));
}
