import {registerHooks} from 'node:module';

/**
 * Observers for what the wallet builds from. Import this module before the wallet. A factory observer runs in
 * place of the real factory and receives it first; the `SpendLedger` observer sees the constructor arguments.
 */
export const spies = {};

/** Sets one observer until the test ends. */
export function observe(t, name, observer) {
  spies[name] = observer;
  t.after(() => { delete spies[name]; });
}

const WRAPPED = {
  'wallet-seam.mjs': {'./journal.mjs': 'createPurchaseJournal', './reservation-lane.mjs': 'createReservationLane',
    './guards.mjs': 'createGuards', '../../dist/spend.js': 'SpendLedger'},
  'wallet.mjs': {'./wallet-seam.mjs': 'requireFundedPurchaseGate'},
};
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const name = WRAPPED[context.parentURL?.split('/src/').at(-1)]?.[specifier];
    return name ? {...resolved, url: `${resolved.url}?spy=${name}`} : resolved;
  },
  load(url, context, next) {
    const [source, name] = url.split('?spy=');
    if (!name) return next(url, context);
    const wrapper = name === 'SpendLedger'
      ? 'class SpendLedger extends real { constructor(...args) { spies.SpendLedger?.(...args); super(...args); } }'
      : `const ${name} = (...args) => spies.${name} ? spies.${name}(real, ...args) : real(...args);`;
    return {format: 'module', shortCircuit: true, source: `
      import {spies} from '${import.meta.url}';
      import {${name} as real} from '${source}';
      export * from '${source}';
      export ${wrapper}`};
  },
});
