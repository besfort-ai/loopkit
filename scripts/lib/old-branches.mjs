// Removes old local branches of tasks from the clone of loop-run, and the folders that were left with them. Only
// the mailbox and git say what may go, and where they don't say it clearly, the branch stays.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { wrote } from './disk.mjs';
import { ID, writeAtomic } from './files.mjs';
import { cleanEnv, mail, mustGit, oneLine, run, tail } from './proc.mjs';
import { continuedBranches } from './unfinished.mjs';

const DAY = 24 * 60 * 60_000;
// So many times longer the branch of a parked task stays, as long as nobody has continued its work.
const PARKED = 3;
// What results say about a change: it is on its way to a pull request, or that is over.
const SENT = 'built';
const OVER = ['merged', 'merged-needs-person', 'closed'];

const isOpen = (msg) => !['done', 'parked'].includes(msg.receipt?.state);

// The local branches of tasks, with the time of their last commit.
function taskBranches(config) {
  const format = '%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)';
  return mustGit(config.repo, ['for-each-ref', `--format=${format}`, 'refs/heads/task/'])
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const [ref, commit, seconds, link] = line.split('\0');
      const id = ref.slice('refs/heads/task/'.length);
      return !link && ID.test(id) ? [{ id, name: `task/${id}`, commit, at: Number(seconds) * 1000 }] : [];
    });
}

// Returns those of the branches that may go. "messages" is the whole mailbox, oldest first.
function mayGo(config, branches, messages) {
  const tasks = messages.filter((m) => m.type === 'task');
  const waitedFor = new Set(tasks.filter(isOpen).flatMap(continuedBranches));
  const continued = new Set(tasks.filter((m) => m.receipt?.state === 'done').flatMap(continuedBranches));
  return branches.filter(({ id, name, at }) => {
    const thread = messages.filter((m) => m.thread === id);
    const work = thread.filter((m) => m.type === 'task' || m.type === 'question');
    // Others may use the same clone. Their tasks are not for this runner to judge.
    if (!work.some((m) => [m.receipt?.agent ?? m.to, ...(m.receipt?.prior ?? [])].includes(config.agent))) return false;
    // Such as a fix that waits.
    if (work.some(isOpen) || waitedFor.has(name)) return false;
    const task = work.findLast((m) => m.type === 'task');
    const results = thread.filter((m) => m.type === 'result' && m.outcome);
    if (task && !results.length) return false;
    // A pull request can be open from the time a change is handed over until a result says that it is merged or
    // closed. The builder can't say that itself. Without any such word, a branch at the origin can have one.
    const last = results.findLast((m) => m.outcome === SENT || (OVER.includes(m.outcome) && m.from !== config.agent));
    const atOrigin = () => Boolean(mustGit(config.repo, ['for-each-ref', `refs/remotes/origin/${name}`]));
    if (last?.outcome === SENT) return false;
    // A result doesn't say which version it is about. After more than one, a newer one can have a pull request of
    // its own, although the last word is about an older one.
    const versions = results.filter((m) => m.outcome === SENT).length;
    if ((!last || versions > 1) && atOrigin()) return false;
    if (task?.receipt.state !== 'parked' || continued.has(name)) return true;
    // Since it was parked, which can be long after its last commit, for example when nothing was changed.
    return Date.now() - Math.max(at, Date.parse(task.receipt.at)) > PARKED * config.keepBranchesDays * DAY;
  });
}

// All worktrees of the clone. One with a detached HEAD has no branch.
function worktrees(config) {
  return mustGit(config.repo, ['worktree', 'list', '--porcelain', '-z']).split('\0\0').filter(Boolean).map((entry) => {
    const lines = entry.split('\0');
    const value = (key) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
    const locked = lines.some((line) => line === 'locked' || line.startsWith('locked '));
    return { path: value('worktree'), branch: value('branch')?.replace('refs/heads/', ''), locked };
  });
}

const samePath = (a, b) => existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);

// "fetch" returns what went wrong. "drop" removes the folder of a task, if there is one.
async function remove(config, { fetch, drop }) {
  mustGit(config.repo, ['worktree', 'prune']);
  const limit = Date.now() - config.keepBranchesDays * DAY;
  const old = taskBranches(config).filter((branch) => branch.at < limit);
  if (!old.length) return;
  // Without it a branch at the origin could be missed.
  const problem = await fetch(config);
  if (problem) throw new Error(problem);
  const { messages, problems } = mail(config, ['all']);
  if (problems.length) throw new Error(`the mailbox holds a message that can't be read: ${problems[0].file}`);
  const trees = worktrees(config);
  let removed = 0;
  for (const { id, name, commit } of mayGo(config, old, messages)) {
    const tree = { path: join(config.work, id), branch: name };
    // Its folder is locked, whatever is checked out there, or the branch is checked out somewhere else, for example
    // by a person or by another runner.
    if (trees.some(({ path, branch, locked }) => (samePath(path, tree.path) ? locked : branch === name))) continue;
    try {
      const folder = existsSync(tree.path);
      drop(config, tree);
      mustGit(config.repo, ['branch', '--quiet', '-D', name]);
      removed += 1;
      console.log(`${new Date().toISOString()} deleted the old branch ${name}, it was at ${commit}${folder ? `, and its folder ${tree.path}` : ''}`);
    } catch (err) {
      console.error(`${new Date().toISOString()} could not delete the old branch ${name}: ${oneLine(err.message)}`);
    }
  }
  if (!removed) return;
  // Only what git would do by itself, so that a deleted commit can still be there. Not in the background,
  // where it would run into the next task.
  const args = ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.autoDetach=false', 'gc', '--auto', '--quiet'];
  const res = await run('git', args, { cwd: config.repo, env: cleanEnv(), minutes: config.networkMinutes });
  if (res.code !== 0) console.error(`${new Date().toISOString()} git gc failed: ${oneLine(tail(res.stderr))}`);
}

// Returns what the runner calls between two tasks. It looks for old branches once a day, also over restarts.
export function branchCleaner(config, actions) {
  if (config.keepBranchesDays === undefined) return async () => {};
  const path = join(config.work, 'old-branches.json');
  let last = 0;
  return async () => {
    try {
      if (!last && existsSync(path)) last = Number(JSON.parse(readFileSync(path, 'utf8')).at) || 0;
    } catch {}
    // Also when the clock was set back.
    if (Math.abs(Date.now() - last) < DAY) return;
    last = Date.now();
    wrote(() => writeAtomic(path, JSON.stringify({ at: last }) + '\n'));
    try {
      await remove(config, actions);
    } catch (err) {
      console.error(`${new Date().toISOString()} no old branch was deleted: ${err.message}`);
    }
  };
}
