// How the unfinished work of a task goes from one agent to another at a usage limit. The first one leaves it in its
// own outbox, next to what is finished. The other one copies it from there into its own clone and checks it, because
// what another agent wrote is data.
import { copyFileSync, mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ID, hasSecret, writeAtomic } from './files.mjs';
import { MAX_BUNDLE, readRegular, unpack } from './outbox.mjs';
import { DIFF, baseRef, git, mustGit } from './proc.mjs';
import { SECRET, cleanSandboxStubs, continuedBranches } from './unfinished.mjs';

// After so many a task or a review is parked.
export const MAX_TAKEOVERS = 3;
const MAX_JSON = 1024 * 1024;
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
// One side of a file with a merge conflict, as git lists it: mode, object, side and path.
const SIDE = /^(100644|100755|120000|160000) ([0-9a-f]{40}|[0-9a-f]{64}) [123]\t([^\0]+)$/;

export function checkMinutes({ takeoverMinutes: minutes }) {
  if (!(typeof minutes === 'number' && minutes >= 0)) throw new Error('takeoverMinutes must be a number of 0 or more');
}

// Whether a limit lasts so long that the work should go to another agent.
export const isLong = (config, until) => Date.parse(until) - Date.now() > config.takeoverMinutes * 60_000;

// Without .json at the end, because the publisher takes every such file in an outbox for finished work.
const savedPath = (outbox, id) => join(outbox, `${id}.saved`);
const gitPath = (tree, name) => resolve(tree.path, mustGit(tree.path, ['rev-parse', '--git-path', name]));

// Everything that the bundle would hold: each commit that main doesn't have, with its text.
const showCommits = (config, commits) => mustGit(config.repo, ['log', '--format=%B', '--cc', '--unified=0', '--no-renames', ...DIFF.slice(1), ...commits, '--not', baseRef(config), '--']);

// Returns the files of the worktree as a tree. It uses a copy of the index, because adding a file there marks its
// conflict as solved, and this agent goes on here when the work can't be given away.
export function filesOf(tree) {
  const index = gitPath(tree, 'index');
  const env = { GIT_INDEX_FILE: `${index}.saved` };
  try {
    copyFileSync(index, env.GIT_INDEX_FILE);
    // Git compares this time with the one of a file, or it could miss a change made right after the index was written.
    const seconds = Math.floor(statSync(index).mtimeMs / 1000);
    utimesSync(env.GIT_INDEX_FILE, seconds, seconds);
    mustGit(tree.path, ['add', '--all'], env);
    return mustGit(tree.path, ['write-tree'], env);
  } finally {
    rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

// Puts the worktree as it is into a bundle: one commit that is never published, with its files, on top of its HEAD
// and of what is being merged. The note next to it holds "state" and the open conflicts. Returns why it can't be done.
export function saveWork(config, tree, msg, state) {
  cleanSandboxStubs(tree);
  const conflicts = mustGit(tree.path, ['ls-files', '--unmerged', '-z']).split('\0').filter(Boolean);
  let merging = [];
  try {
    merging = readRegular(gitPath(tree, 'MERGE_HEAD'), MAX_JSON).toString().split('\n').filter(Boolean);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const parents = [mustGit(tree.path, ['rev-parse', 'HEAD']), ...merging].flatMap((commit) => ['-p', commit]);
  const work = mustGit(tree.path, ['commit-tree', ...parents, '-m', 'Work in progress', filesOf(tree)]);
  // The work that the task goes on from is in this clone only.
  const [from] = continuedBranches(msg);
  const draft = from ? git(config.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${from}^{commit}`]).out : '';
  // The texts as they are, because JSON puts a letter in front of what begins a line.
  if (hasSecret([showCommits(config, [work, draft].filter(Boolean)), ...Object.values(state), ...conflicts].join('\n'))) return SECRET;
  const refs = { [`refs/heads/turn/${msg.id}`]: work, ...(draft && { [`refs/heads/draft/${msg.id}`]: draft }) };
  if (conflicts.length) {
    // Git can have made a side only for this merge. Then no commit holds it, so all of them get one.
    const sides = conflicts.map((side, i) => side.replace(SIDE, (_, mode, object) => `${mode} ${mode === '160000' ? 'commit' : 'blob'} ${object}\t${i}`));
    refs[`refs/heads/sides/${msg.id}`] = mustGit(tree.path, ['commit-tree', '-m', 'Conflicts', mustGit(tree.path, ['mktree', '-z'], {}, `${sides.join('\0')}\0`)]);
  }
  const note = JSON.stringify({ ...state, draft, conflicts }) + '\n';
  const path = savedPath(config.outbox, msg.id);
  mkdirSync(config.outbox, { recursive: true });
  try {
    for (const [ref, commit] of Object.entries(refs)) mustGit(config.repo, ['update-ref', ref, commit]);
    mustGit(config.repo, ['bundle', 'create', '--quiet', `${path}.tmp`, ...Object.keys(refs), '--not', baseRef(config)]);
  } finally {
    for (const ref of Object.keys(refs)) git(config.repo, ['update-ref', '-d', ref]);
  }
  if (statSync(`${path}.tmp`).size > MAX_BUNDLE || Buffer.byteLength(note) > MAX_JSON) {
    rmSync(`${path}.tmp`);
    return 'the work is too large to hand it to another agent';
  }
  renameSync(`${path}.tmp`, `${path}.bundle`);
  writeAtomic(path, note);
  return '';
}

// Whether these are conflicts, and this clone has the content of every side.
function areConflicts(config, conflicts) {
  if (!Array.isArray(conflicts) || !conflicts.every((side) => typeof side === 'string' && SIDE.test(side))) return false;
  const objects = conflicts.map((side) => side.match(SIDE)).filter(([, mode]) => mode !== '160000').map(([, , object]) => object);
  if (!objects.length) return true;
  const found = mustGit(config.repo, ['cat-file', '--batch-check'], {}, `${objects.join('\n')}\n`);
  return found.split('\n').every((line) => / blob \d+$/.test(line));
}

// Marks the files as not solved again, as they were for the agent before. What is in them stays.
function reopen(tree, conflicts) {
  const solved = conflicts.map((side) => side.replace(SIDE, (_, mode, object, path) => `0 ${'0'.repeat(object.length)}\t${path}`));
  mustGit(tree.path, ['update-index', '-z', '--index-info'], {}, `${[...new Set(solved), ...conflicts].join('\0')}\0`);
}

const text = (value) => (typeof value === 'string' ? value : '');

// Makes the folder of the task look exactly like the one that was saved, except for files that git ignores. "drop"
// removes what an earlier turn of this agent left there. Returns the saved state, or a problem that stays. It throws
// when a later try can help.
export async function loadWork(config, msg, tree, drop) {
  const path = savedPath(msg.savedIn ?? config.outbox, msg.id);
  const copy = join(config.work, `${msg.id}.incoming`);
  const broken = { problem: 'The work that another agent saved at its usage limit is missing or broken, so nobody can go on from it. What was committed before is still on the branch of the task, and a new task in this thread goes to the agent that has this branch.' };
  let saved;
  let work;
  try {
    try {
      saved = JSON.parse(readRegular(path, MAX_JSON));
      writeFileSync(copy, readRegular(`${path}.bundle`, MAX_BUNDLE));
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) return broken;
      throw err;
    }
    work = await unpack(config, { branch: `turn/${msg.id}` }, copy);
    if (!work || !saved || !areConflicts(config, saved.conflicts)) return broken;
    const [, head, ...merging] = mustGit(config.repo, ['rev-list', '--parents', '-n', '1', work]).split(' ');
    if (!head) return broken;
    const [from = ''] = continuedBranches(msg);
    // Any other name is refused later, and must not move a branch such as main here.
    if (from.startsWith('task/') && ID.test(from.slice('task/'.length)) && COMMIT.test(saved.draft)) {
      if (!git(config.repo, ['rev-list', '--objects', '--quiet', saved.draft, '--not', baseRef(config)]).ok) return broken;
      // A task of its own can have added commits to this branch here since the work was saved. So it only moves forward,
      // and only from the commit that was looked at. An empty one means that the branch must not exist yet.
      const ref = `refs/heads/${from}`;
      const here = git(config.repo, ['rev-parse', '--verify', '--quiet', ref]).out;
      if (!here || git(config.repo, ['merge-base', '--is-ancestor', here, saved.draft]).ok) mustGit(config.repo, ['update-ref', ref, saved.draft, here]);
    }
    drop();
    mustGit(config.repo, ['worktree', 'add', '--quiet', '-B', tree.branch, tree.path, head]);
    mustGit(tree.path, ['read-tree', '--reset', '-u', work]);
    if (merging.length) writeFileSync(gitPath(tree, 'MERGE_HEAD'), `${merging.join('\n')}\n`);
    if (saved.conflicts.length) reopen(tree, saved.conflicts);
  } finally {
    rmSync(copy, { force: true });
    // Git keeps the commits for a while, also without this name.
    git(config.repo, ['update-ref', '-d', `refs/incoming/turn/${msg.id}`]);
  }
  const { costUsd, attempt } = saved;
  const isCost = Number.isFinite(costUsd) && costUsd >= 0;
  return {
    attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : 1,
    state: {
      costUsd: isCost ? costUsd : 0,
      ...((!isCost || saved.costUnknown) && { costUnknown: true }),
      lastFailure: text(saved.lastFailure),
      lastText: text(saved.lastText),
      // For the report. A time or a name that doesn't fit is left out there.
      ...(Number.isFinite(Date.parse(text(saved.startedAt))) && { startedAt: saved.startedAt }),
      ...(text(saved.model) && { model: saved.model }),
    },
  };
}
