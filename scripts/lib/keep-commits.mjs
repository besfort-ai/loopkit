// For a task that asks to keep its commits: finds the line that asks for it, checks every commit before it
// becomes public, asks GitHub whether a merge commit is allowed, and compares the merge with its two sides.
import { hasSecret } from './files.mjs';
import { SKIPS_TESTS, changedFiles, isProtected } from './outbox.mjs';
import { DIFF, baseRef, findForbidden, git, mustGit } from './proc.mjs';
import { findWorkNotes } from './public-text.mjs';

const LINE = 'Merge: commit';
// Each commit takes a few runs of git, so a bundle with very many could hold everything up.
const MAX_COMMITS = 200;

// Whether a task for any of these builders asks for it, on a line of its own. "history" is the thread from the
// mailbox. Only tasks of whoever gave the first one count: a task to fix something can quote what others wrote.
export function asksToKeepCommits(history, builder) {
  const builders = Array.isArray(builder) ? builder : [builder];
  const tasks = history.filter((msg) => msg.type === 'task' && builders.includes(msg.to) && msg.trust === 'instruction');
  return tasks.some((msg) => msg.from === tasks[0].from && msg.body.split('\n').some((line) => line.trimEnd() === LINE));
}

// The commits that are not on main yet, oldest first.
export const newCommits = (config, sha, ...more) => mustGit(config.repo, ['rev-list', '--reverse', '--topo-order', ...more, sha, '--not', baseRef(config)]).split('\n').filter(Boolean);

const parentsOf = (config, commit) => mustGit(config.repo, ['rev-list', '--parents', '--max-count=1', commit]).split(' ').slice(1);

// For a merge this is only what differs from what git makes of its two sides, such as a conflict solved by hand.
const show = (config, commit, ...more) => mustGit(config.repo, ['show', '--remerge-diff', '--format=', '--no-renames', ...DIFF.slice(1), ...more, commit, '--']);

// "text" is all that the commit itself holds, with author and committer, but without the ids of files and parents.
export function readCommit(config, commit) {
  const text = mustGit(config.repo, ['cat-file', 'commit', commit]).replace(/^tree .*\n(parent .*\n)*/, '');
  return { commit, text, isMerge: parentsOf(config, commit).length > 1, diff: show(config, commit) };
}

// The merges of this branch. "byHand" is what was changed by hand in them. "unshown" holds the ids of those with more
// than two branches, for which git can't show that. One run of git finds them all, however many commits there are.
export function newMerges(config, sha) {
  const byHand = [];
  const unshown = [];
  for (const line of newCommits(config, sha, '--merges', '--parents')) {
    const [commit, ...parents] = line.split(' ');
    const diff = parents.length === 2 ? show(config, commit) : '';
    if (parents.length > 2) unshown.push(commit);
    else if (diff) byHand.push({ commit, diff });
  }
  return { byHand, unshown };
}

function commitProblem(config, commit) {
  if (parentsOf(config, commit).length > 2) return "merges more than two branches at once, and the review can't show what that changes";
  const { text, diff } = readCommit(config, commit);
  if (hasSecret(`${text}\n${diff}`)) return 'holds something that looks like a secret';
  if (SKIPS_TESTS.test(text)) return 'has a text that tells GitHub to skip the tests';
  const files = show(config, commit, '--name-only', '-z').split('\0').filter(Boolean);
  const words = [findForbidden(config.forbidden, { text }), findWorkNotes(text)].filter(Boolean).join(', ');
  if (words) return `has words in its author or text that must not become public (${words})`;
  const inside = findForbidden(config.forbidden, { diff, files: files.join('\n') });
  if (inside) return `contains internal notes (${inside})`;
  const touched = files.filter((file) => isProtected(config, file));
  return touched.length ? `changes protected files (${touched.join(', ')}), which only a person may do` : '';
}

// Returns why these commits may not become public as they are, or an empty string. It never changes one.
export function inspectCommits(config, sha) {
  const commits = newCommits(config, sha);
  if (commits.length > MAX_COMMITS) return `it has ${commits.length} commits, and the limit for a change that keeps them is ${MAX_COMMITS}`;
  for (const commit of commits) {
    const problem = commitProblem(config, commit);
    if (problem) return `its commit ${commit.slice(0, 12)} ${problem}. Commits are kept as they are, so none was changed`;
  }
  return '';
}

// Returns which setting on GitHub forbids a merge commit, or an empty string. "rules" are those of the base branch.
export function mergeCommitProblem({ base }, repo, rules) {
  if (repo?.allow_merge_commit === undefined) return `GitHub doesn't say whether "Allow merge commits" is on in the settings of the repository. The token needs the right to read and write contents`;
  if (repo.allow_merge_commit !== true) return '"Allow merge commits" is off in the settings of the repository';
  const all = (type) => rules.filter((rule) => rule.type === type).map((rule) => rule.parameters ?? {});
  if (all('required_linear_history').length) return `a rule for ${base} has "Require linear history" on`;
  if (all('pull_request').some(({ allowed_merge_methods: methods }) => methods && !methods.includes('merge'))) return `"Allowed merge methods" in a rule for ${base} doesn't have "Merge"`;
  if (all('merge_queue').some(({ merge_method: method }) => method && method !== 'MERGE')) return `the merge queue in a rule for ${base} has another "Merge method" than a merge commit`;
  return '';
}

// Looks at a pull request that was merged. Returns what is wrong with the merge, or an empty string.
// "head" is its last commit and "merge" the commit GitHub names for the merge. main has to be fetched before.
export function mergedProblem(config, head, merge, nameFiles) {
  if (!git(config.repo, ['merge-base', '--is-ancestor', head, baseRef(config)]).ok) {
    return `Its commits are not on ${config.base}, because it was not merged with a merge commit. Keep the branch until they are.`;
  }
  const parents = parentsOf(config, merge);
  // Without a merge commit of its own the branch itself is on main, and nothing was put together.
  if (merge === head || parents.length !== 2) return '';
  const made = git(config.repo, ['merge-tree', '--write-tree', ...parents]);
  const [tree] = made.out.split('\n');
  // 1 means conflicts. Then there is a tree too, and no merge can be the same without a person.
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`git merge-tree: ${made.err}`);
  const files = changedFiles(config, tree, `${merge}^{tree}`);
  return files.length ? `The merge ${merge} holds something else than its two sides give together, in ${nameFiles(files)}. Look at it before anything is built on ${config.base}.` : '';
}
