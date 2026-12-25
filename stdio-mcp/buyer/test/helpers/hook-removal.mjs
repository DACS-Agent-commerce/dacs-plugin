// Takes one registration of a test hook off again before the program loads anything, so a test can show that a proof needs it.
// Load it after that hook. Its query names the registration.
const name = new URL(import.meta.url).search.slice(1);
const {[name]: registration} = await import(name === 'signHook' ? './keystore-sign-hook.mjs' : './entry-observe-hook.mjs');
registration.deregister();
