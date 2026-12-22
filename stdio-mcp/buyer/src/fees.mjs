import * as client from '@kynesyslabs/dacs-client';

/** Number of paid writes covered by a single approval. */
export const PAID_WRITES_PER_APPROVAL = 1;

/**
 * Split the price and verified storage reserve between the two stage debits.
 * Throws TypeError for an invalid SDK fee ceiling or invalid amounts.
 */
export function reservationParts(priceOs, storageReserveOs) {
  const ceiling = client.PAID_WRITE_FEE_CEILING_OS;
  if (typeof ceiling !== 'string' || !/^[1-9][0-9]*$/.test(ceiling)) {
    throw new TypeError('fee_ceiling_invalid');
  }
  const networkFeeOs = BigInt(ceiling);
  if (typeof priceOs !== 'bigint' || priceOs <= 0n ||
      typeof storageReserveOs !== 'bigint' || storageReserveOs < 0n) {
    throw new TypeError('reservation_parts_invalid');
  }
  return {
    anchor: {priceOs: 0n, networkFeeOs, storageFeeOs: storageReserveOs},
    payment: {priceOs, networkFeeOs, storageFeeOs: 0n},
  };
}
