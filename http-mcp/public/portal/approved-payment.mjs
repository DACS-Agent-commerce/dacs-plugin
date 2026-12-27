// The purchase the buyer approved, kept by this browser so that each payment is compared with it before a wallet is asked.
// A record is built from the terms on the page and the text the buyer signs, never from a payment or a later answer.
// It holds no token, capability, signature or key.
const RAIL = 'demos-native:DEM';
const OS_PER_DEM = 1_000_000_000n;
export const MAX_RECORD_CHARS = 8192;
const MEMBERS = ['operation', 'termsHash', 'payee', 'amountOs', 'rail', 'network', 'chainIdentity', 'payer', 'domain', 'transportBinding'];
const keyOf = (id) => `dacs:approved:${id}`;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';
const hasExactly = (value, names) => isRecord(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
const isAmountOs = (value) => typeof value === 'string' && /^[1-9]\d{0,77}$/.test(value);
// The simulated network has no chain identity.
const isChainIdentity = (value, mode) => isText(value) || (value === null && mode === 'simulated-fixture');
const addressOf = (value) => (typeof value === 'string' && /^(0x)?[0-9a-f]{64}$/i.test(value) ? value.toLowerCase().replace(/^0x/, '') : null);
const sameAddress = (a, b) => addressOf(a) !== null && addressOf(a) === addressOf(b);

// "<amount> DEM" as the buyer reads it, in OS; null when it is not a plain decimal number.
function demTextToOs(text) {
  const [, whole, fraction = ''] = /^(\d{1,78})(?:\.(\d{1,9}))? DEM$/.exec(text) ?? [];
  return whole === undefined ? null : String(BigInt(whole) * OS_PER_DEM + BigInt(fraction.padEnd(9, '0')));
}
// The wallet reads a digit string as OS and a whole number as DEM.
function wireAmountToOs(value) {
  if (isAmountOs(value)) return value;
  return Number.isSafeInteger(value) && value > 0 ? String(BigInt(value) * OS_PER_DEM) : null;
}
// The same members and values, whatever their order.
const ordered = (value) => {
  if (Array.isArray(value)) return value.map(ordered);
  return isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, ordered(value[name])])) : value;
};
const sameValue = (a, b) => JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));

/** Returns the frozen record of purchase `id` when `value` has exactly the known members, each of its kind; otherwise null. */
export function readApproved(value, id) {
  if (!hasExactly(value, MEMBERS)) return null;
  const { domain, transportBinding } = value;
  const known = isText(id) && value.operation === id && isText(value.termsHash) && addressOf(value.payee) && addressOf(value.payer)
    && isAmountOs(value.amountOs) && value.rail === RAIL && isRecord(domain) && isText(value.network) && value.network === domain.network
    && isChainIdentity(value.chainIdentity, domain.mode) && value.chainIdentity === domain.chainIdentity
    && (transportBinding === null || isRecord(transportBinding));
  if (!known) return null;
  const text = JSON.stringify(Object.fromEntries(MEMBERS.map((name) => [name, value[name]])));
  return text.length <= MAX_RECORD_CHARS ? JSON.parse(text, (_name, member) => Object.freeze(member)) : null;
}

/** Returns the frozen record of what the buyer approves. Throws an error that names the first field in which the text to sign differs from the displayed terms. */
export function approvedPayment({ id, terms, termsHash, address, message }) {
  const need = (same, field) => {
    if (!same) throw new Error(`The text to sign does not match the terms shown (${field}).`);
  };
  const lines = typeof message === 'string' ? message.split('\n') : [];
  const line = (name) => {
    const found = lines.filter((text) => text.startsWith(`${name}: `));
    return found.length === 1 ? found[0].slice(name.length + 2) : null;
  };
  const { domain, network, rail } = terms ?? {}, amountOs = terms?.price?.amountOs, payee = terms?.seller?.payee, payer = terms?.buyer?.wallet;
  need(isText(id) && line('operation') === id, 'purchase');
  need(isText(termsHash) && line('terms-hash') === termsHash, 'terms hash');
  need(sameAddress(payee, line('payee')), 'recipient');
  need(isAmountOs(amountOs) && line('amount-os') === amountOs && demTextToOs(`${terms.price.amount} DEM`) === amountOs && demTextToOs(line('amount')) === amountOs, 'amount');
  need(rail === RAIL && line('rail') === rail, 'currency');
  need(isRecord(domain) && isText(network) && domain.network === network && line('network') === network, 'network');
  need(isChainIdentity(domain.chainIdentity, domain.mode) && line('network-identity') === `genesis ${domain.chainIdentity}`, 'network');
  need(sameAddress(payer, address) && sameAddress(payer, line('address')), 'payer');
  const record = readApproved({ operation: id, termsHash, payee, amountOs, rail, network, chainIdentity: domain.chainIdentity, payer, domain,
    transportBinding: terms.protocol?.transportBinding ?? null }, id);
  need(record, 'network details');
  return record;
}

const needMatch = (same, field) => {
  if (!same) throw new Error(`The payment does not match the purchase you approved (${field}).`);
};
function needRecord(record) {
  const approved = readApproved(record, record?.operation);
  needMatch(approved, 'approval record');
  return approved;
}

/** Compares a wallet payload and the connected address with the record. Throws an error that names the first field that differs. */
export function matchApproved(record, payload, address) {
  const approved = needRecord(record), content = payload?.content, data = content?.data;
  const call = Array.isArray(data) && data.length === 2 && data[0] === 'native' ? data[1] : null;
  needMatch(content?.type === 'native' && hasExactly(call, ['nativeOperation', 'args']) && call.nativeOperation === 'send'
    && Array.isArray(call.args) && call.args.length === 2, 'currency');
  const [to, amount] = call.args;
  needMatch(sameAddress(content.to, approved.payee) && sameAddress(to, approved.payee), 'recipient');
  needMatch(wireAmountToOs(content.amount) === approved.amountOs && wireAmountToOs(amount) === approved.amountOs, 'amount');
  needMatch(sameAddress(content.from, approved.payer) && sameAddress(address, approved.payer), 'payer');
}

/** Compares the network in the server's latest terms with the record. Throws an error that names the network when it differs. */
export function matchTerms(record, terms) {
  const approved = needRecord(record);
  needMatch(terms?.network === approved.network && sameValue(terms.domain, approved.domain), 'network');
}

/** Returns the approved network in the form in which the page checks a wallet session against terms. */
export const approvedTerms = ({ domain, transportBinding }) => ({ domain, protocol: { transportBinding } });

/** Keeps one record per purchase in this browser. `storage()` returns the browser's storage and may throw where it is blocked. */
export function createApprovedPayments(storage) {
  // Holds the record for this page when the browser refuses to save it.
  const held = new Map();
  function saved(id) {
    try { return readApproved(JSON.parse(storage().getItem(keyOf(id))), id); } catch { return null; }
  }
  /** Returns the record of this purchase, or null when there is none that can be read. */
  const read = (id) => saved(id) ?? held.get(id) ?? null;
  /** Saves the record. Throws when it is not a complete record of this purchase. */
  function save(id, value) {
    const record = readApproved(value, id);
    if (!record) throw new Error('This is not a complete record of the approved purchase.');
    held.set(id, record);
    try { storage().setItem(keyOf(id), JSON.stringify(record)); } catch { /* This page still holds it. */ }
    if (saved(id)) held.delete(id);
  }
  /** Forgets the record of a purchase that has ended. */
  function remove(id) {
    held.delete(id);
    try { storage().removeItem(keyOf(id)); } catch { /* A record that stays only allows the payment it describes. */ }
  }
  return { save, read, remove };
}
