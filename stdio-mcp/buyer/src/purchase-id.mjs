// The one check of a purchase ID's shape: the client's own, for journal keys, saved purchases and charges. And the key of a Listing's first purchase.
import {createHash} from 'node:crypto';
export {isPurchaseOperationId as isPurchaseId} from '@kynesyslabs/dacs-client';
/** The key under which the first purchase of one Listing is saved, so that the same request finds it again. */
export const firstPurchaseKey = ({listingId, version, seller}) => `stdio-first:${createHash('sha256').update(JSON.stringify([listingId, version, seller])).digest('hex')}`;
