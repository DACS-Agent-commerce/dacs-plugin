/** Maximum fixed purchase price in base units, excluding fees. */
export const MAX_PRICE_OS = 3_000_000_000n;

const RAIL_ID = 'demos-native:DEM';
const PHASES = ['negotiate-fixed-price', 'commit-payee-bound-agreement', 'pay-dem', 'deliver-storage-program'];
const PRICE = /^(0|[1-9][0-9]*)(?:\.([0-9]{0,8}[1-9]))?$/;

function isSupportedPrice(amount) {
  if (typeof amount !== 'string' || amount.length > 24) return false;
  const match = PRICE.exec(amount);
  if (!match) return false;
  const baseUnits = BigInt(match[1] + (match[2] ?? '').padEnd(9, '0'));
  return baseUnits > 0n && baseUnits <= MAX_PRICE_OS;
}

const isNativeRail = rail => rail !== null && typeof rail === 'object' && Object.keys(rail).length === 2
  && rail.railId === RAIL_ID && rail.railVersion === 1;

/** Names every fixed-price testnet requirement a Listing fails, in a fixed order. Malformed Listings fail and never throw. */
export function protocolSupport(listing) {
  const {pipeline, acceptedRails, offering, pricing, terms} = listing ?? {};
  const phases = Array.isArray(pipeline) ? pipeline : [], rails = Array.isArray(acceptedRails) ? acceptedRails : [];
  const deadline = terms?.deadlineSecAfterCommit;
  const checks = {
    pipeline: phases.length === PHASES.length && PHASES.every((kind, index) => phases[index]?.kind === kind),
    rail: phases[2]?.parameters?.rail === RAIL_ID,
    accepted_rails: rails.some(isNativeRail),
    deliverable: offering?.deliverable?.kind === 'storage-program',
    pricing: pricing?.kind === 'fixed' && pricing.price?.currency === 'DEM',
    deadline: Number.isSafeInteger(deadline) && deadline >= 1 && deadline <= 86_400,
    acceptance_model: terms?.acceptanceModel === undefined,
    price: isSupportedPrice(pricing?.price?.amount),
  };
  const reasons = Object.keys(checks).filter(name => !checks[name]);
  return {supported: reasons.length === 0, reasons};
}
