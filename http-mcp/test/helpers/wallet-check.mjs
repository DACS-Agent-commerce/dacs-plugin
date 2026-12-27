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
