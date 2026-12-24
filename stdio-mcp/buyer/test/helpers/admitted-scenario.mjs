// What the children of the service tests do. `job.role` picks one; each answers plain data only.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import { createDeliveringSeller } from './admitted-inputs.mjs';

const requestOf = ({ accountId, job: { listingId, version, seller, key = 'TEST-admitted-prepare' } }) =>
  ({ accountId, listingId, version, seller, idempotencyKey: key, protocol: OFFLINE_AGREEMENT_MODE });

const roles = {
  /** Prepare once, and show what the client saved next to what it returned. */
  async prepare(world) {
    const { service, protocol, readers, fixture: { counts, listing } } = world;
    const isReady = [protocol.available, protocol.supportsMode(OFFLINE_AGREEMENT_MODE)];
    const { created, operation } = await service.prepare(requestOf(world)), saved = readers.operation(operation.id);
    assert.deepEqual(saved, operation);
    const { protocol: terms, domain } = saved.terms, { stage, listing: kept } = saved.state.protocol;
    const { sellerCommitment, sellerAgreementProjection, nativePayment, nativePaymentEvidence, sellerTransport, transportBinding, sellerAgent, jobId } = terms;
    return { isReady, created, id: operation.id, status: saved.status, stage, isWholeListing: isDeepStrictEqual(kept, listing), expiresAt: saved.expiresAt,
      domain: { network: domain.network, chainIdentity: domain.chainIdentity },
      terms: { sellerCommitment, sellerAgreementProjection, nativePayment, nativePaymentEvidence, sellerTransport: sellerTransport.authority, isBound: transportBinding !== undefined, sellerAgent, jobId },
      history: readers.history(operation.id).map(({ type }) => type), counts: { ...counts } };
  },
  /** Prepare, or say with which code it was refused, and count what it touched. */
  async refused(world) {
    const { service, db, fixture: { counts, journal } } = world, before = JSON.stringify(await journal.read());
    const code = await service.prepare(requestOf(world)).then(({ created }) => created ? 'created' : 'replayed', error => error.code);
    const rows = Object.fromEntries(['operations', 'operation_events', 'approvals'].map(table => [table, db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n]));
    return { code, rows, isJournalUnchanged: JSON.stringify(await journal.read()) === before, counts: { ...counts } };
  },
  async history(world) {
    const { service, ops, readers } = world, { operation: { id } } = await service.prepare(requestOf(world)), created = readers.history(id);
    const steps = [1, 2].map(n => { const before = readers.history(id); ops.record(id, 'probe', { n }); return { before, after: readers.history(id) }; });
    return { created, steps, own: ops.history(id).length };
  },
  /** The kind of service that a seller's answers to two purchases show, next to the kind that the service was built with. */
  async delivery(world) {
    const { service, readers, fixture: { options }, job } = world, seller = createDeliveringSeller(job.input), answers = [];
    for (const key of ['one', 'two']) {
      const { operation: { id } } = await service.prepare(requestOf({ ...world, job: { ...job, key } }));
      answers.push(seller.deliver({ purchaseId: id, agreementHash: readers.operation(id).termsHash }));
    }
    return { declared: options.service.kind, shown: answers[0] === answers[1] ? 'fixed-text' : 'depends on the purchase' };
  },
  notData: () => ({ run() {} }),
  symbol: () => Symbol('x'),
  circular() { const value = {}; value.self = value; return value; },
  missing: () => undefined,
  throws() { throw Object.assign(Error('scenario stopped'), { code: 'scenario_stopped' }); },
  exits: () => process.exit(7),
  opened: () => 'opened',
};
export default world => roles[world.job.role](world);
