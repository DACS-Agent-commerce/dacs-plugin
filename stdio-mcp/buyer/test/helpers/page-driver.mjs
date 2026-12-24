// Answers the approval pages of one purchase for a test: in their fixed order, each at most once. No error and no member names a link.
const ORDER = [1, 'create', 2, 'payment'], TIMEOUT_MS = 5_000, LINK = /^(http:\/\/127\.0\.0\.1:\d{1,5})(\/a\/[\w-]{43})$/;
const unavailable = () => new Error('approval unavailable');

/**
 * `links` is an async iterable of the links that the terminal shows, `pending` settles when the purchase does, and `cards` holds for each
 * identifier the HTML parts that its page must show. `seen` counts the links and `approved` lists the accepted identifiers.
 * Until `hasStarted()` is true no page can be approved. Once `signal` aborts, every selection is refused and none is recorded.
 */
export function createPageDriver({links, pending, cards, hasStarted = () => true, signal = new AbortController().signal}) {
  const shown = [], approved = [];
  let seen = 0, isBusy = false, isOver = false, hasEnded = false, last, wake = () => {};
  function finish() { isOver = true; wake(); }
  function end() { hasEnded = true; wake(); }
  Promise.resolve(pending).then(finish, finish);
  signal.addEventListener('abort', () => wake());
  (async () => {
    for await (const link of links) { seen++; shown.push(link); wake(); }
  })().then(end, end);

  /** The next link that the terminal shows. Refused once the purchase is over, the driver has ended or no link can come any more. */
  async function nextLink() {
    while (!shown.length && !isOver && !hasEnded && !signal.aborted) await new Promise(resolve => { wake = resolve; });
    if (isOver || !shown.length) throw unavailable();
    if (seen !== approved.length + 1) throw new Error('more pages than decisions');
    const [, origin, path] = LINK.exec(shown.shift()) ?? [];
    if (!origin) throw new Error('not an approval link');
    return {origin, path};
  }
  const load = (url, init) => fetch(url, {...init, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])});

  /** Allows one selection at a time and only a known identifier. */
  async function select(card, isAllowed, work) {
    if (!ORDER.includes(card)) throw new TypeError('invalid card');
    if (isBusy || !isAllowed()) throw unavailable();
    isBusy = true;
    try { await work(); } catch (error) { throw signal.aborted ? unavailable() : error; } finally { isBusy = false; }
  }

  /** Waits for the page of the next card, checks it and approves it once. */
  const approve = card => select(card, () => hasStarted() && !isOver && ORDER[approved.length] === card && Object.hasOwn(cards, card), async () => {
    const {origin, path} = await nextLink(), page = await load(origin + path), html = await page.text(), action = `${path}/approve`;
    if (page.status !== 200 || ![...cards[card], `<form method="post" action="${action}"`].every(part => html.includes(part))) throw new Error('the page shows another card');
    if (isOver) throw unavailable();
    const form = Object.freeze({url: origin + action, method: 'POST', headers: Object.freeze({origin, 'content-type': 'application/x-www-form-urlencoded'}), body: ''});
    const {status} = await load(form.url, form);
    signal.throwIfAborted();
    if (status !== 200) throw new Error('the approval was refused');
    approved.push(card);
    last = {card, form, isPressed: false};
  });

  /** Sends the form that was just accepted once more. Resolves when the page refuses it or its port is closed. */
  const pressAgain = card => select(card, () => last?.card === card && !last.isPressed, async () => {
    last.isPressed = true;
    const status = await load(last.form.url, last.form).then(answer => answer.status, error => {
      if (error.cause?.code === 'ECONNREFUSED') return 'closed';
      throw new Error('the second press got no answer');
    });
    if (status !== 'closed' && !(status >= 400 && status < 500)) throw new Error('the second press was not refused');
  });

  return Object.freeze({approve, pressAgain, get seen() { return seen; }, get approved() { return [...approved]; }});
}
