// The page accepts only the two fields returned by a successful wallet check.
export function walletEffect(operationId, purpose, read) {
  return {
    operationId, purpose,
    async approvalRefresh() {
      const answer = await read(operationId);
      return typeof operationId === 'string' && operationId.length > 0 && answer?.id === operationId
        && answer.ready === true && Object.keys(answer).length === 2;
    },
  };
}

// Standalone wallet cases have a local purchase in place of a portal.
export function localEffect(id, purpose, current) {
  return { ...walletEffect(id, purpose, () => ({ id, ready: current() })), approval: current };
}

// Capture the reviewed terms and step, then ask the purchase route again at key use.
export function portalEffect(view, step, request, check) {
  const { id, termsHash, terms } = view;
  const bound = { id, termsHash, contentHash: terms.listing.contentHash, wallet: terms.buyer.wallet, ...request };
  const body = step === 'agreement' ? { agreement: bound } : step === 'approval' ? { approval: bound }
    : { signature: { ...bound, step } };
  return walletEffect(id, step, async () => {
    const { status, body: answer } = await check(body);
    return status === 200 ? answer : null;
  });
}

// A direct journal pass has a saved claim instead of a page and its Start response.
export function createEffect(id, delivery) {
  return walletEffect(id, 'agreementCreate', key => {
    delivery.checkChallenge(key);
    const claim = delivery.forOperation(key);
    return { id: key, ready: claim?.state === 'claimed' && claim.retirement === null && delivery.effectAuthority(key).ok === true };
  });
}
