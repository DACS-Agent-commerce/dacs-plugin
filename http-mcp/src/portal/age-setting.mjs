// The one place where a person of this server changes how old a credential check may be. Only the page's two routes call it.
// Which ages there are, what they mean and why one is refused is the SDK's (CRED.require).

/**
 * `storeFor(accountId)` is one person's store (createAgeSettingStore), `read` the SDK's readAgeSetting, `words` its
 * ageWords and `days` its CREDENTIAL_AGE_DAYS. `demandable()` says whether anything can be demanded yet.
 */
export function createAgePage({ storeFor, read, words, days, demandable, now }) {
  const shown = (setting, refused) => ({ ages: setting.ok ? setting.value : null, days, words: setting.ok ? words(setting.value, demandable()) : [], refused });
  const show = (accountId, refused = null) => {
    const setting = read(storeFor(accountId).read());
    return shown(setting, refused ?? (setting.ok ? null : "Your setting for the age of a credential check can't be read. Choose it again."));
  };
  return Object.freeze({
    show: (accountId) => show(accountId),
    /** A refused value writes nothing: the answer shows the setting that still stands. */
    save(accountId, value) {
      const saved = storeFor(accountId).save(value, now());
      return saved.ok ? shown(saved, null) : show(accountId, saved.error.reason);
    },
  });
}
