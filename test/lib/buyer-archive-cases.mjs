/** Addresses checked as part of the approval record, before any archive request. */
export function malformedLocators(url) {
  return [url.replace('https:', 'http:'), url.replace('://', '://user@'), `${url}?query`, `${url}#fragment`];
}

/** Plans for one archive in a complete batch. The log holds each requested address without its query. */
export function redirectCases(plan, url) {
  const host = new URL(url).hostname === 'registry.npmjs.org' ? 'registry.npmjs.org' : 'release-assets.githubusercontent.com';
  const [a, b, c, d] = [1, 2, 3, 4].map((hop) => `https://${host}/archive-${hop}.tgz`);
  const redirect = (location, delayMs) => ({ kind: 'redirect', location, delayMs });
  const chain = { [url]: redirect(`${a}?token=redirect-query`), [a]: redirect(b), [b]: redirect(c) };
  const expected = (extra = []) => [...Object.keys(plan), ...extra].sort();
  return [
    { responses: { ...chain, [c]: plan[url] }, requests: expected([a, b, c]), status: 0 },
    { responses: { ...chain, [c]: redirect(d) }, requests: expected([a, b, c]), status: 1, problem: 'too many redirects' },
    { responses: { [url]: redirect(a.replace('https:', 'http:')) }, requests: expected(), status: 1, problem: 'unsafe redirect' },
    { responses: { [url]: redirect('https://other.invalid/file.tgz?token=redirect-query') }, requests: expected(), status: 1, problem: 'unsafe redirect' },
    { responses: { [url]: redirect() }, requests: expected(), status: 2, problem: 'redirect missing Location' },
    { responses: { [url]: redirect('http://[::1') }, requests: expected(), status: 2, problem: 'malformed redirect Location' },
  ];
}

export const REDIRECT_DEADLINE_MS = 4_000;

/** Two same-host hops, each shorter than the fixture deadline and together longer. */
export function delayedRedirect(plan, url) {
  const hop = new URL('/archive-hop.tgz', url).href;
  const responses = {
    ...plan,
    [url]: { kind: 'redirect', location: hop, delayMs: REDIRECT_DEADLINE_MS / 2 },
    [hop]: { kind: 'redirect', location: url, delayMs: REDIRECT_DEADLINE_MS * 5 / 8 },
  };
  return { responses, requests: [...Object.keys(plan), hop].sort() };
}
