// A document for the served App scripts: #app parses every HTML string it is given, so a test sees elements,
// attributes and text apart. The page tests keep fakeDocument, which refuses HTML.
import assert from 'node:assert/strict';
import { renderToolResult, uiHtml, uiResources } from '../../src/mcp/ui.mjs';
import { Parser } from 'htmlparser2';
import { fakeDocument } from './portal-auto-dom.mjs';

const VOID = ['meta'];
/** Parses `html` into the document's nodes. An element that is left open, or closed without being opened, is refused. */
export function parse(document, html) {
  const root = document.createElement('root');
  let at = root;
  const parser = new Parser({
    onopentag(name, attributes) {
      const node = document.createElement(name);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
      at.append(node);
      at = node;
    },
    // The parser gives the text around each entity in pieces.
    ontext(text) {
      const last = at.children.at(-1);
      if (last?.tag === '#text') last.value += text;
      else at.append(document.createTextNode(text));
    },
    onclosetag(name, implied) { assert.ok((!implied || VOID.includes(name)) && at.tag === name, 'app-html:unclosed:' + name); at = at.parent; },
    oncomment() { assert.fail('app-html:comment'); },
    onprocessinginstruction(name) { assert.equal(name, '!doctype', 'app-html:instruction'); },
    onerror(error) { throw error; },
  }, { decodeEntities: true });
  parser.end(html);
  assert.equal(at, root, 'app-html:unclosed');
  return root.children;
}

export function appOutputDocument(transform = html => html) {
  const document = fakeDocument(), app = document.getElementById('app');
  document.writes = [];
  Object.defineProperty(app, 'innerHTML', { set(html) {
    const nodes = parse(document, transform(html));
    document.writes.push(nodes);
    app.replaceChildren(...nodes);
  } });
  return document;
}

const views = new Map([{}, { signalsOn: true }, { ledger: true }, { reportView: true }]
  .flatMap(options => uiResources(options).map(view => [uiHtml(view), view.uri])));

/** Match the exact served page before calling the functions used for its script. */
export function showInApp(html, result, transform) {
  const uri = views.get(html);
  assert.ok(uri, 'unknown App document');
  const document = appOutputDocument(transform);
  const previous = globalThis.document;
  try {
    globalThis.document = document;
    renderToolResult(document, uri, structuredClone(result));
    return document;
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}
