// The payment driver of src/engine-pay.mjs. It notes each driver and the exact ports it was made with, and changes neither. In test processes only.
import { createPayDriver as createReal } from '../../src/engine-pay.mjs';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');
/** Every driver that was made in this process, and the argument of each. */
export const payDriverHook = { drivers: [], args: [] };
export function createPayDriver(ports) {
  payDriverHook.args.push(ports);
  const driver = createReal(ports);
  payDriverHook.drivers.push(driver);
  return driver;
}
