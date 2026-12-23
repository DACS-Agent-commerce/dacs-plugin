import { spawnSync } from 'node:child_process';

const FULL_COMMIT = /^[0-9a-f]{40}$/;

/**
 * Checks the SDK checkout `source` before anything is installed from it: `commit` (the pin) is a full id, `lockCommit` names the
 * same commit, the checkout is at it with full history, and that history holds every commit of `required` (`[{ commit, why }]`).
 * Returns nothing. Throws an error that names the commit at fault.
 */
export function checkSdkSource({ source, commit, lockCommit, required }) {
  const git = (...args) => spawnSync('git', args, { cwd: source, encoding: 'utf8' });
  if (!FULL_COMMIT.test(commit)) throw new Error(`the pinned SDK commit ${commit} is not a full 40-character id`);
  if (lockCommit !== commit) throw new Error(`the http-mcp lock names SDK commit ${lockCommit}, not the pinned ${commit}`);
  const head = git('rev-parse', 'HEAD').stdout?.trim();
  if (head !== commit) throw new Error(`the SDK checkout is at ${head}, not the pinned ${commit}`);
  if (git('rev-parse', '--is-shallow-repository').stdout?.trim() !== 'false') throw new Error(`the SDK checkout is shallow, so the history of ${commit} cannot be checked`);
  if (!Array.isArray(required) || required.length === 0) throw new Error('the list of required commits names no required SDK commit');
  for (const { commit: needed, why } of required) {
    if (!FULL_COMMIT.test(needed)) throw new Error(`the required SDK commit ${needed} (${why}) is not a full 40-character id`);
    if (git('merge-base', '--is-ancestor', needed, commit).status !== 0) throw new Error(`the required SDK commit ${needed} (${why}) is not in the history of ${commit}`);
  }
}
