/**
 * The paths that a router's `use(...args)` names, as a route list shows them: each path of a list without its last slash, and a
 * pattern as it is written. A `use` without a path gives one empty text.
 */
export function mountPaths([first]) {
  const paths = [first].flat(Infinity);
  if (typeof paths[0] === 'function') return [''];
  return paths.map((path) => (typeof path === 'string' ? path.replace(/\/$/, '') : String(path)));
}
