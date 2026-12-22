import express from 'express';
import { sameOrigin } from './wallet-rpc.mjs';
/** Same-origin wallet stop endpoint. */
export const STOP_STATE_PATH = '/portal/api/stop-state';
/** Returns a router that reports stopped whenever the local check cannot confirm otherwise. */
export function createStopStateRouter({ config, stopped, limiter, logger }) {
  const router = express.Router();
  router.post(STOP_STATE_PATH, sameOrigin(config), limiter, async (_req, res) => {
    let blocked = true;
    try { blocked = await stopped() !== false; }
    catch { logger?.warn?.('portal_stop_check_failed'); }
    res.set('cache-control', 'no-store').json({ stopped: blocked });
  });
  return router;
}
