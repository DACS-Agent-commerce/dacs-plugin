// The fee limit values that the server, the page's gate and the wallet must read alike. Each of them runs through this one table.

/** A readable limit above the fees of every test world, as the client passes it with a CREATE. */
export const TEST_FEE_LIMIT = Object.freeze({ feeCeilingOs: '50000000000' });

/** The text of a positive whole number of OS without a leading zero, up to 19 digits. */
export const READABLE_FEE_LIMITS = Object.freeze(['1', '18000000000', '9999999999999999999']);

/** Every other value is no limit. The last one has 20 digits. */
export const UNREADABLE_FEE_LIMITS = Object.freeze([undefined, null, 18_000_000_000, '', '0', '-1', '01', '1.5', ' ', '1 ', '1\n', '10000000000000000000']);
