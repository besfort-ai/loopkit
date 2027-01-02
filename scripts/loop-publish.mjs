#!/usr/bin/env node
// Zero-dependency publisher: turns reviewed work from the outbox of loop-run into pull requests.
//
//   node scripts/loop-publish.mjs --config loop.publish.json [--once]
//
// Run it as its own OS user. It is the only program with a token that can push, and it treats the
// outbox as untrusted: it checks every bundle again before anything becomes public. Nothing leaves
// without a yes from loop-review for exactly these commits, this title and this public text. The work
// notes of the builder, and what it leaves for a person, are never part of what it pushes or opens. It merges
// when every required check is there and green and GitHub allows it. Otherwise it sends the work back to the builder.
// What askPaths or askAlways leave to a person becomes a pull request too, but it never merges that.
// The builder's own commits stay on the machine: what goes out is one new commit with the reviewed files.
// Only when the task itself asks to keep its commits, they go out unchanged and are merged with a merge commit.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { beat } from './lib/beat.mjs';
import { failureLogs } from './lib/ci-log.mjs';
import { hasSecret, writeAtomic } from './lib/files.mjs';
import { github } from './lib/github.mjs';
import { asksToKeepCommits, inspectCommits, mergeCommitProblem, mergedProblem } from './lib/keep-commits.mjs';
import { OUTBOX_DEFAULTS, changedFiles, changesUi, checkUiPaths, cleanName, collect, fetchBase, forThread, inspect, isOutdated, mainChanged, matchesPath, meetingPoint, readRegular, uiProblem, unpack, updatedCommit } from './lib/outbox.mjs';
import { baseRef, fitReport, git, loadConfig, mail, mustGit, mustNetworkGit, oneLine, sleep, stopOnSignal, tail } from './lib/proc.mjs';
import { findWorkNotes, textProblem } from './lib/public-text.mjs';
import { readTeam, teamPath, teamRound } from './lib/team.mjs';
import { usageArgs } from './lib/usage.mjs';
import { askVisibility, readVisibility, writeVisibility } from './lib/visibility.mjs';

const DEFAULTS = { ...OUTBOX_DEFAULTS, visibilityFile: '', requiredChecks: [], askPaths: [], askAlways: false, reviewerTokenFile: '', pollSeconds: 60, networkMinutes: 10, stopSeconds: 10, takeoverMinutes: 10 };
const REQUIRED = ['agent', 'reportTo', 'mail', 'outbox', 'repo', 'state', 'slug', 'tokenFile'];
const MAX_VERDICT = 256 * 1024;
const MAX_NAMES = 50;
// So many rounds in a row GitHub may show another commit that the publisher pushed itself, before a person hears of it.
const OLD_ANSWERS = 5;

const allowedBuilders = (config) => (config.builders ? config.builders.map((one) => (typeof one === 'string' ? one : one.agent)) : [config.builder]);

function send(config, to, type, re, subject, body, outcome, usage) {
  const args = ['send', '--to', to, '--type', type, '--re', re, '--subject', oneLine(subject)];
  if (outcome) args.push('--outcome', outcome);
  args.push(...usageArgs(usage));
  return mail(config, args, body);
}

// A result for reportTo carries its outcome. A task for the builder has none.
function tell(config, to, type, re, subject, body, outcome, usage) {
  try {
    return send(config, to, type, re, subject, body, outcome, usage);
  } catch (err) {
    // The mailbox refused it: the thread is full, because the two sides go in circles, or the text quotes
    // a key. Never re-send the refused body in the fallback.
    const why = oneLine(err.message);
    // Without an outcome it was a task that can't be handed out, so a person has to take over.
    return send(config, config.reportTo, 'result', re, 'A change needs a look', `The mailbox refused the full text: ${why}`, outcome ?? 'needs-person', usage);
  }
}

const askForUpdate = (config, { id, title, builder }) =>
  tell(config, builder ?? config.builder, 'task', id, `Fix: ${title}`, `${config.base} moved on since the review. Bring the branch up to date with ${config.base} and check that the change is still right.`);

const prPath = (config, thread) => join(config.state, `${thread}.json`);
const save = (config, pr) => {
  writeAtomic(prPath(config, pr.thread), JSON.stringify(pr, null, 2) + '\n');
  return pr;
};

const remote = (config) => config.remote ?? `https://github.com/${config.slug}.git`;

// As code, so that a file name can't mention accounts or add text of its own.
function nameFiles(files) {
  const names = files.slice(0, MAX_NAMES).map((file) => `\`${file.replace(/[`\p{C}\p{Zl}\p{Zp}]/gu, '?')}\``);
  return names.join(', ') + (files.length > MAX_NAMES ? ` and ${files.length - MAX_NAMES} more` : '');
}

// The sentence that leaves a pull request to a person, or nothing when the publisher may merge it.
// Once it was left to a person it stays so ("person"), also when a later version or the settings change.
// This is about who merges. What is left to do besides that is the builder's "forPerson" in the note.
function personNote(config, { start, sha, person, keepCommits }) {
  const files = config.askPaths.length ? changedFiles(config, start, sha).filter((file) => matchesPath(config.askPaths, file)) : [];
  if (!files.length && !config.askAlways && !person) return '';
  let what = nameFiles(files);
  if (config.askAlways || !files.length) what = `all of its files${what && `, above all ${what}`}`;
  return `Only a person may merge this pull request, after a look at ${what}.${keepCommits ? ' Use "Create a merge commit" for it, because its commits have to be kept.' : ''}`;
}

// What a refused review took. The round counts the refusals of the thread too, because with several reviewers
// each one knows only its own.
function refusedUsage(config, note, verdict) {
  const before = mail(config, ['thread', note.thread]).filter((msg) => msg.from === config.agent && msg.took?.rounds !== undefined);
  return { ...verdict, rounds: Math.max(before.length + 1, Number.isInteger(verdict.rounds) ? verdict.rounds : 0) };
}

// Finds the mailbox task for this note and whether the thread asks to keep its commits.
// Only the mailbox says so, never the note of the builder.
function readTask(config, note) {
  const history = mail(config, ['thread', note.thread]);
  const builders = allowedBuilders(config);
  // Otherwise a note could choose the task it is merged for, or the first task is gone and only later ones are left.
  const task = history[0]?.id === note.thread ? history.find((msg) => msg.id === note.id && builders.includes(msg.to)) : null;
  if (!task) {
    const who = builders.length === 1 ? builders[0] : `any of ${builders.join(', ')}`;
    throw new Error(`${note.id} is no message for ${who} in a whole thread ${note.thread}`);
  }
  return {
    builder: task.to,
    keepCommits: asksToKeepCommits(history.filter((msg) => msg.from !== config.agent), builders),
  };
}

const keepsCommits = (config, note) => readTask(config, note).keepCommits;

// For a pull request that was opened with one new commit, and only then a task asked to keep the commits.
const askedTooLate = (config) => `The pull request was opened before the task asked to keep its commits. It holds one new commit instead of them, so merging it doesn't bring them to ${config.base}, and it is not squashed. To go on, close it, delete its branch on GitHub and give one more task in the same thread. Then the commits go out in a new pull request.`;

// Whether the branch on GitHub, if there is one, holds only commits that this version holds too.
async function holdsPublished(config, gh, { branch }, sha) {
  const found = await mustNetworkGit(config, config.repo, ['ls-remote', remote(config), `refs/heads/${branch}`], gh.gitEnv());
  return !found || git(config.repo, ['merge-base', '--is-ancestor', found.split('\t')[0], sha]).ok;
}

// Null as long as there is no review of exactly this version.
function verdictFor({ verdicts }, note, digest) {
  const path = join(verdicts, `${note.id}.json`);
  if (!existsSync(path)) return null;
  const verdict = JSON.parse(readRegular(path, MAX_VERDICT));
  return verdict.digest === digest ? verdict : null;
}

// Whether the workflows on main are no longer those the branch starts from. GitHub takes the older ones in a push
// for a change of workflows and refuses it without the right for that, which the publisher doesn't have.
const hasOldWorkflows = (config, { start }) => changedFiles(config, start, baseRef(config)).some((file) => file.startsWith('.github/workflows/'));

const publishedRef = (note) => `refs/published/${note.branch}`;
// The commit of the last push, whether or not it arrived.
const sentRef = (note) => `refs/sent/${note.branch}`;

async function push(config, gh, note, sha) {
  mustGit(config.repo, ['update-ref', sentRef(note), sha]);
  await mustNetworkGit(config, config.repo, ['push', '--quiet', remote(config), `${sha}:refs/heads/${note.branch}`], gh.gitEnv());
  mustGit(config.repo, ['update-ref', publishedRef(note), sha]);
}

// A push can arrive and still end with an error. Then its commit is public, and the next one has to build on it.
async function confirmPush(config, gh, note) {
  const [sent, last] = [sentRef(note), publishedRef(note)].map((ref) => git(config.repo, ['rev-parse', '--verify', '--quiet', ref]).out);
  if (!sent || sent === last) return;
  const found = await mustNetworkGit(config, config.repo, ['ls-remote', remote(config), `refs/heads/${note.branch}`], gh.gitEnv());
  if (found.split('\t')[0] === sent) mustGit(config.repo, ['update-ref', publishedRef(note), sent]);
}

// One commit with the reviewed files, title and public text, on top of what is already public of this branch.
// So a refused version, and every step in between, never leaves the machine. Returns nothing when GitHub
// would compare from another point than the reviewer did, because then the merge could undo work on main.
function reviewedCommit(config, note, sha, { start, at }) {
  const files = (commit) => mustGit(config.repo, ['rev-parse', '--verify', `${commit}^{tree}`]);
  const last = git(config.repo, ['rev-parse', '--verify', '--quiet', publishedRef(note)]).out;
  const hasStart = last && git(config.repo, ['merge-base', '--is-ancestor', start, last]).ok;
  const parents = [last, hasStart ? '' : start].filter(Boolean).flatMap((commit) => ['-p', commit]);
  // With the time of the review a second try after a cut-off push gives the same commit.
  const commit =
    hasStart && files(last) === files(sha)
      ? last
      : mustGit(config.repo, ['-c', 'user.useConfigOnly=true', 'commit-tree', ...parents, '-m', note.title, '-m', note.publicText, files(sha)], {
          GIT_AUTHOR_DATE: at,
          GIT_COMMITTER_DATE: at,
        });
  return meetingPoint(config, commit) === start ? commit : '';
}

// The screenshots go out in a commit of their own, on a branch of their own, so that they are never part of the
// change. Returns what the pull request shows. The branch is named after the commit, so nothing is pushed over.
async function publishProof(config, gh, note, at) {
  const entries = note.proof.shots.map(({ name, data }) => `100644 blob ${mustGit(config.repo, ['hash-object', '-w', '--stdin'], {}, data)}\t${name}\n`);
  const tree = mustGit(config.repo, ['mktree'], {}, entries.join(''));
  const commit = mustGit(config.repo, ['-c', 'user.useConfigOnly=true', 'commit-tree', tree, '-m', `Screenshots for ${note.branch}`], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  await mustNetworkGit(config, config.repo, ['push', '--quiet', remote(config), `${commit}:refs/heads/loop-proof/${note.id}-${commit.slice(0, 12)}`], gh.gitEnv());
  const images = note.proof.shots.map(({ name }) => `![${name}](https://github.com/${config.slug}/blob/${commit}/${name}?raw=true)`);
  return `## Checked in a browser\n\n0 console errors, 0 responses with status 400 or above.\n\n${images.join('\n\n')}`;
}

// "again" collects the digests of the changes that need a new review, and "waiting" what each of them waits for.
// "from" is the builder and its outbox. "round" says who reviews, when several agents may.
async function publish(config, gh, file, from, { again, waiting, round }) {
  const { note, digest, bundle, writer } = collect({ ...config, outbox: from.outbox }, file, join(config.state, 'incoming'));
  try {
    if (round && !round.hasThread(note, from.agent)) return '';
    const { builder, keepCommits } = readTask(config, note);
    const work = await unpack(config, note, bundle);
    const problem = inspect(config, note, work, writer) || (keepCommits && inspectCommits(forThread(config, note.thread, writer), work));
    if (problem) {
      tell(config, config.reportTo, 'result', note.id, `Not published: ${note.title}`, `The change stays on this machine because ${problem}.`, 'needs-person');
      return 'refused';
    }
    // Before the verdict counts, so that a yes can't let work notes through.
    const unproven = uiProblem(config, note, work);
    if (unproven) {
      tell(config, builder, 'task', note.id, `Fix: ${note.title}`, `The change is not published because ${unproven}. Nothing new is public. Hand it over again on the same branch.`);
      return 'sent back';
    }
    const unfit = textProblem(note);
    if (unfit) {
      tell(config, builder, 'task', note.id, `Fix: ${note.title}`, `The change is not published because ${unfit}. Nothing new is public. Hand it over again on the same branch, with a title and a public text for the commit and the pull request. Everything else belongs in the work notes.`);
      return 'sent back';
    }
    const nobody = (why) => tell(config, config.reportTo, 'result', note.id, `Nobody may review: ${note.title}`, `The change is not published, because ${why}. It waits until another agent is named there.`, 'needs-person');
    const hasVerdict = (verdicts) => {
      try {
        return Boolean(verdictFor({ verdicts }, note, digest));
      } catch {
        return false;
      }
    };
    const turn = round ? round.review(note, digest, from, nobody, hasVerdict) : { verdicts: config.verdicts, waits: `review of ${file}` };
    if (turn.gaveUp) {
      tell(config, config.reportTo, 'result', note.id, `Review parked: ${note.title}`, `The change is not published, because ${turn.gaveUp}. Nothing new is public. For a new review, give one more task in the same thread.`, 'needs-person');
      return 'parked';
    }
    const verdict = turn.verdicts && verdictFor(turn, note, digest);
    if (!verdict) {
      waiting.push(turn.waits);
      return '';
    }
    if (verdict.approve !== true) {
      tell(config, builder, 'task', note.id, `Fix: ${note.title}`, `The review refused the change. Nothing is public yet. Fix it on the same branch.\n${tail(String(verdict.text))}`, undefined, refusedUsage(config, note, verdict));
      return 'sent back';
    }
    if (verdict.sha !== work) throw new Error('this is not the reviewed commit');
    if (keepCommits && verdict.everyCommit !== true) {
      tell(config, builder, 'task', note.id, `Fix: ${note.title}`, 'The commits of this change are kept, and the review covers only the difference at the end, not every commit. Nothing new is public. Hand it over again on the same branch for a new review, also when there is nothing to change.');
      return 'sent back';
    }
    const path = prPath(config, note.thread);
    const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    // The base of the pull request was changed after this task was given, so the yes can be from before that. The
    // builder already has a newer task. Ids begin with the time.
    const { reviewFrom } = saved;
    if (reviewFrom && note.id < reviewFrom) return 'needs a newer version';
    // A kept commit has to meet main where the reviewer saw it too.
    const kept = () => (meetingPoint(config, work) === verdict.start ? work : '');
    const isUi = config.uiPaths.length && changesUi(config, changedFiles(config, verdict.start, work));
    // Main changed the same files. When that leaves the reviewed change as it is, it goes on with main taken in.
    // Not with kept commits, and not with screenshots, which show the state before.
    const outdated = isOutdated(config, work, verdict);
    const updated = outdated && !keepCommits && !isUi && !hasOldWorkflows(config, verdict) ? updatedCommit(config, verdict, work) : null;
    const reviewed = updated ? { ...verdict, start: updated.start, main: updated.start } : verdict;
    const isOld = !updated && (outdated || hasOldWorkflows(config, verdict));
    await confirmPush(config, gh, note);
    const sha = isOld ? '' : keepCommits ? kept() : reviewedCommit(config, note, updated?.sha ?? work, reviewed);
    if (!sha) {
      askForUpdate(config, { ...note, builder });
      return 'sent back';
    }
    const owner = config.slug.split('/')[0];
    const [open] = await gh.rest('GET', `/pulls?state=open&head=${owner}:${encodeURIComponent(note.branch)}&base=${config.base}`);
    const { person, asked, baseChanges, pushed: before = [], unsettled } = saved.number === open?.number ? saved : {};
    const forPerson = personNote(config, { start: reviewed.start, sha, person, keepCommits });
    // What the publisher pushed itself, also when the last push was cut off before it was noted down.
    const ours = [sha, git(config.repo, ['rev-parse', '--verify', '--quiet', publishedRef(note)]).out];
    const pushed = [...new Set([...before, ours[1], sha].filter(Boolean))];
    if (forPerson && open && !ours.includes(open.head.sha) && pushed.includes(open.head.sha)) {
      throw new Error(`GitHub shows an earlier commit of pull request ${open.number}, so the newer version waits`);
    }
    let why = '';
    if (forPerson && open && !ours.includes(open.head.sha)) {
      why = `${open.html_url} holds commits by someone else, so this newer version stays on this machine. A person has to decide.`;
    } else if (keepCommits && !(await holdsPublished(config, gh, note, sha))) {
      why = `The branch ${note.branch} on GitHub has commits that the new version doesn't hold. The commits of this task are kept, so nothing is pushed over them. A person has to decide.`;
      if (open) why += ` Until then this program doesn't merge the pull request: ${open.html_url}`;
      if (open && saved.number === open.number && !saved.keepCommits) why += `\n\n${askedTooLate(config)}`;
    }
    if (why) {
      tell(config, config.reportTo, 'result', note.id, `Not pushed: ${note.title}`, why, 'needs-person');
      // "held" keeps the older version from being merged as if nothing had happened, until a newer one is pushed.
      // What this version leaves for a person still counts when the pull request is merged.
      if (saved.number) save(config, { ...saved, held: true, ...(note.forPerson && { forPerson: note.forPerson }) });
      return 'not pushed';
    }
    // A yes for a private repository let internal content through. Asked as late as possible, and an error stops here.
    if (verdict.private === true && !(await askVisibility(gh))) {
      if (!config.visibilityFile) throw new Error('the review was for a private repository, and it is public now. Set visibilityFile, so that the reviewer hears of it');
      again.push(digest);
      waiting.push(turn.waits);
      return '';
    }
    const text = { title: note.title, body: `${forPerson && `${forPerson}\n\n`}${note.publicText}\n\n---\nWritten and reviewed by automated agents.` };
    // The screenshots are for the pull request alone, not for the message of the merge.
    const shown = isUi ? { ...text, body: `${text.body}\n\n${await publishProof(config, gh, note, verdict.at)}` } : text;
    // The text first: if GitHub fails here, nothing is half done.
    if (open) await gh.rest('PATCH', `/pulls/${open.number}`, shown);
    // Before the push, so that its commit is known as our own, also when the round fails before the end.
    const known = open && saved.number === open.number && { ...saved, pushed };
    if (known) save(config, known);
    await push(config, gh, note, sha);
    // This version is public now, also when the round fails before the end, so the report has to hold its notes.
    if (known) save(config, { ...known, workNotes: note.workNotes });
    const { number } = open ?? (await gh.rest('POST', '/pulls', { ...shown, head: note.branch, base: config.base }));
    if (config.reviewerTokenFile) {
      const reviewer = github(config, config.reviewerTokenFile);
      // A reviewer that has read private texts can repeat them in its own words, so then its text stays here.
      const keep = note.workNotes || note.forPerson || findWorkNotes(String(verdict.text ?? ''));
      await reviewer.rest('POST', `/pulls/${number}/reviews`, { commit_id: sha, event: 'APPROVE', body: String((!keep && verdict.text) || 'Approved by automated review.') });
    }
    save(config, { number, thread: note.thread, id: note.id, builder, ...text, sha, pushed, unsettled, publicText: note.publicText, start: reviewed.start, main: reviewed.main, keepCommits, person: Boolean(forPerson), asked, baseChanges, reviewFrom, forPerson: note.forPerson, workNotes: note.workNotes, private: verdict.private === true });
    return `pull request ${number}`;
  } finally {
    rmSync(bundle, { force: true });
  }
}

const RED = ['failure', 'timed_out'];

// The names of the failed steps, and the jobs whose log says more. What a log holds goes into a block of its own.
async function describe(gh, run) {
  const jobs = await gh.list(`/actions/runs/${run.id}/jobs`, 'jobs');
  const failed = jobs.filter((job) => !['success', 'skipped', 'neutral'].includes(job.conclusion));
  const where = failed.map((job) => [job.name, job.steps?.find((step) => step.conclusion === 'failure')?.name].filter(Boolean).join(' / '));
  return { line: `${run.name} failed (${where.join(', ')}). See ${run.html_url}`, jobs: failed.filter((job) => RED.includes(job.conclusion)) };
}

// GitHub has no rules for a private repository on its free plan and answers exactly like this. Then there are none.
// Any other refusal, such as a token without the right, says nothing about the rules and stops the merge.
const HAS_NO_RULES = /"message":\s*"Upgrade to GitHub \w+ or make this repository public/;
async function branchRules(gh, base) {
  try {
    return await gh.list(`/rules/branches/${base}`);
  } catch (err) {
    if (err.status === 403 && HAS_NO_RULES.test(err.message)) return [];
    throw err;
  }
}

// The names of the checks a merge needs: from the rulesets, the older branch protection and the settings.
async function requiredChecks(config, gh) {
  const base = encodeURIComponent(config.base);
  const rules = await branchRules(gh, base);
  const { protection } = await gh.rest('GET', `/branches/${base}`);
  const inRules = rules.filter((rule) => rule.type === 'required_status_checks').flatMap((rule) => rule.parameters.required_status_checks);
  return [...new Set([...inRules.map((check) => check.context), ...(protection?.required_status_checks?.contexts ?? []), ...config.requiredChecks])];
}

// Says which required checks are not green, or nothing. A check that has not started is in no list, so this goes
// by the names that have to be there. "failed" holds the red ones by name and link, never the text of their findings,
// which could carry instructions. "jobs" are those of them whose log says more. "stuck" names what waiting alone doesn't change, once all workflow runs are completed.
async function notGreen(config, gh, sha, runs) {
  const names = await requiredChecks(config, gh);
  if (!names.length) {
    const why = `no check is required by name for ${config.base}. Add a rule for it on GitHub, or name the checks in requiredChecks`;
    return { why, stuck: why, failed: [], jobs: [] };
  }
  const found = [];
  const add = (name, state, final, url, job) => found.push({ name, state, final, url, job });
  const addAll = (checks) => checks.forEach((check) => add(check.name, check.conclusion ?? check.status, check.status === 'completed', check.html_url));
  for (const run of runs) {
    for (const job of await gh.list(`/actions/runs/${run.id}/jobs`, 'jobs')) add(job.name, job.conclusion ?? job.status, job.status === 'completed', job.html_url, job);
  }
  let unread = '';
  // Only for what isn't a job of a workflow. Not every token may read these two, and then the name stays missing.
  const readOthers = async (path, key, use) => {
    try {
      use(await gh.list(path, key));
    } catch (err) {
      if (err.status !== 403 && err.status !== 404) throw err;
      unread = " (this token can't read the checks of other apps)";
    }
  };
  if (names.some((name) => !found.some((check) => check.name === name))) {
    await readOthers(`/commits/${sha}/check-runs`, 'check_runs', addAll);
    await readOthers(`/commits/${sha}/status`, 'statuses', (all) => all.forEach(({ context, state, target_url }) => add(context, state, state !== 'pending', target_url)));
  }
  // Two workflows can hold a check of the same name. Then all of them have to be green.
  const open = names.flatMap((name) => {
    const same = found.filter((check) => check.name === name);
    return same.length ? same.filter((check) => check.state !== 'success') : [{ name, state: `missing${unread}`, final: true }];
  });
  const say = (checks) => [...new Set(checks.map((check) => `${check.name} is ${check.state}`))].join(', ');
  const link = (url) => (/^https?:\/\/\S+$/.test(url) ? ` See ${url}` : '');
  const red = open.filter((check) => RED.includes(check.state));
  const failed = [...new Set(red.map((check) => `${check.name} failed.${link(check.url)}`))];
  const jobs = red.map((check) => check.job).filter(Boolean);
  return open.length ? { why: say(open), stuck: say(open.filter((check) => check.final)), failed, jobs } : null;
}

// Tells the lead once, and says in the pull request when main gets in its way. That is a comment, because the
// description may hold the words of a person by now. Returns the pull request as it is saved.
async function leaveToPerson(config, gh, pr, now, forPerson) {
  const keep = (change) => save(config, (pr = { ...pr, ...change }));
  if (!pr.person) {
    // It was opened before the settings asked for a person.
    await gh.rest('PATCH', `/pulls/${pr.number}`, { body: `${forPerson}\n\n${now.body ?? ''}` });
    keep({ person: true });
  }
  if (!pr.asked) {
    tell(config, config.reportTo, 'result', pr.id, `Needs a person: ${pr.title}`, `${now.html_url}\n${forPerson}`, 'needs-person');
    keep({ asked: true });
  }
  await fetchBase(config);
  const head = now.head.sha;
  if (!git(config.repo, ['cat-file', '-e', `${head}^{commit}`]).ok) {
    await mustNetworkGit(config, config.repo, ['fetch', '--quiet', '--no-tags', remote(config), `refs/heads/task/${pr.thread}`], gh.gitEnv());
  }
  // What a person already merged from main is part of the branch and needs no word.
  const known = [pr.main, head];
  const files = changedFiles(config, meetingPoint(config, head) || pr.start, head);
  const changed = mainChanged(config, files, known) ? files.filter((file) => mainChanged(config, [file], known)) : [];
  const said = pr.moved?.head === head ? pr.moved.files : null;
  if (changed.some((file) => !said?.includes(file)) || (now.mergeable_state === 'dirty' && !said)) {
    const base = `\`${config.base}\``;
    const why = changed.length ? `${base} has newer changes to files of this pull request: ${nameFiles(changed)}.` : `This pull request conflicts with ${base} now.`;
    await gh.rest('POST', `/issues/${pr.number}/comments`, { body: `${why} The branch stays as it is. Please check that the change is still right before you merge it.` });
    keep({ moved: { head, files: changed } });
  }
  return pr;
}

// What the builder wrote about the merged version, for reportTo alone. The mailbox refuses a message with a key
// as a whole, and then the link and what is left for a person would be lost with it.
function workNotes({ workNotes: notes }) {
  if (!notes) return '';
  return hasSecret(notes) ? 'The work notes are left out, because they hold something that looks like a secret.' : `Work notes:\n\n${notes}`;
}

// The ids of the events that gave a pull request another base.
async function baseChangesOf(gh, number) {
  const events = await gh.list(`/issues/${number}/events`);
  return events.filter(({ event }) => ['base_ref_changed', 'automatic_base_change_succeeded'].includes(event)).map(({ id }) => id);
}

// GitHub shows a commit that the publisher pushed itself, but not the one it expects. Right after a push that is
// mostly an answer from before it, so nothing happens until it is still so after some rounds.
function waitForAnswer(config, pr, { html_url: url, head }) {
  const late = (pr.late ?? 0) + 1;
  if (late === OLD_ANSWERS) {
    tell(config, config.reportTo, 'result', pr.id, `Shows an earlier commit: ${pr.title}`, `GitHub shows commit ${head.sha} for ${url}, and not ${pr.sha}, which belongs there. This program pushed both. Either GitHub still gives an old answer, or the branch was set back, or the last push was not finished. Nothing is merged as long as it is like that. A person has to look.`, 'needs-person');
  }
  if (late <= OLD_ANSWERS) save(config, { ...pr, late, unsettled: pr.unsettled || late === OLD_ANSWERS });
  return `pull request ${pr.number}: GitHub shows an earlier commit`;
}

// GitHub shows the expected commit again. Whoever was told to look at another one hears that this is over.
function settle(config, pr, url, forPerson) {
  if (!pr.unsettled) return save(config, { ...pr, late: 0 });
  const next = forPerson ? 'As before, only a person may merge it.' : 'This program goes on with it by itself.';
  tell(config, config.reportTo, 'result', pr.id, `Settled: ${pr.title}`, `${url} is at commit ${pr.sha} now, the one that was pushed after the review. Nobody has to act on the earlier message about another commit any more. ${next}`, forPerson ? 'needs-person' : 'waiting');
  // Without "sentBack", so that another commit is told again when it comes back.
  return save(config, { ...pr, late: 0, unsettled: false, sentBack: undefined });
}

const APPROVED_UPDATE = 'Approved by automated review. The base branch was then merged in without conflicts, and the change is the reviewed one.';

// Takes main into an open pull request that fell behind, so that the builder doesn't have to. Returns whether that
// was done. The new commit has to pass the checks like any other.
async function bringUpToDate(config, gh, pr) {
  // An older pull request has no public text saved. Screenshots would show the state before.
  if (pr.keepCommits || !pr.publicText || (config.uiPaths.length && changesUi(config, changedFiles(config, pr.start, pr.sha)))) return false;
  const updated = updatedCommit(config, pr, pr.sha);
  if (!updated) return false;
  const note = { branch: `task/${pr.thread}`, title: pr.title, publicText: pr.publicText };
  // An earlier update may have arrived although its push ended with an error. On top of it, this one fits both ways.
  if (pr.updating) mustGit(config.repo, ['update-ref', publishedRef(note), pr.updating.sha]);
  const at = mustGit(config.repo, ['log', '-1', '--format=%cI', updated.sha]);
  const sha = reviewedCommit(config, note, updated.sha, { start: updated.start, at });
  if (!sha) return false;
  // Noted before the push, so that the commit is known as our own, also when the round ends right after it.
  save(config, { ...pr, pushed: [...new Set([...(pr.pushed ?? []), sha])], updating: { sha, start: updated.start, main: updated.start } });
  await push(config, gh, note, sha);
  return true;
}

// Once GitHub shows the updated commit, it is the one to check and merge.
async function adoptUpdate(config, { updating, ...pr }) {
  // Its push may have ended with an error, and a later version has to build on what is public.
  mustGit(config.repo, ['update-ref', publishedRef({ branch: `task/${pr.thread}` }), updating.sha]);
  if (config.reviewerTokenFile) {
    const reviewer = github(config, config.reviewerTokenFile);
    await reviewer.rest('POST', `/pulls/${pr.number}/reviews`, { commit_id: updating.sha, event: 'APPROVE', body: APPROVED_UPDATE });
  }
  return save(config, { ...pr, ...updating, late: 0 });
}

async function follow(config, gh, pr) {
  const now = await gh.rest('GET', `/pulls/${pr.number}`);
  if (pr.updating?.sha === now.head.sha) pr = await adoptUpdate(config, pr);
  if (now.merged || now.state === 'closed') {
    let [subject, body, outcome] = now.merged ? ['Merged', now.html_url, 'merged'] : ['Closed without merging', now.html_url, 'closed'];
    // "merged" says that nothing is left, so it must not be used while a person has something to do.
    if (now.merged && pr.forPerson) [subject, body, outcome] = ['Merged, a person has to act', `${body}\n\nA person still has to:\n\n${pr.forPerson}`, 'merged-needs-person'];
    if (now.merged) {
      let problem = '';
      if (pr.keepCommits) {
        await fetchBase(config);
        problem = mergedProblem(config, now.head.sha, now.merge_commit_sha, nameFiles);
      } else if (keepsCommits(config, pr)) {
        problem = `The task asks to keep its commits, but they are not on ${config.base}: the pull request was opened before that and held one new commit instead of them.`;
      }
      if (problem) [subject, body, outcome] = ['Check the merge', `${problem}\n\n${body}`, 'needs-person'];
    }
    tell(config, config.reportTo, 'result', pr.id, `${subject}: ${pr.title}`, fitReport('', [body, now.merged && workNotes(pr)].filter(Boolean).join('\n\n'), ''), outcome);
    renameSync(prPath(config, pr.thread), join(config.state, 'closed', `${pr.thread}-${pr.number}.json`));
    return '';
  }
  const isExpected = now.head.sha === pr.sha;
  if (!isExpected && pr.pushed?.includes(now.head.sha)) return waitForAnswer(config, pr, now);
  const forPerson = personNote(config, pr);
  if (isExpected && !pr.held && (pr.late || pr.unsettled)) pr = settle(config, pr, now.html_url, forPerson);
  if (forPerson) pr = await leaveToPerson(config, gh, pr, now, forPerson);
  if (pr.sentBack === now.head.sha) return '';
  if (pr.held) return `pull request ${pr.number} waits for a person, because a newer version is not pushed`;
  const waits = `pull request ${pr.number} ${forPerson ? 'waits for a person' : `(${now.mergeable_state})`}`;
  const sentBack = (more) => save(config, { ...pr, sentBack: now.head.sha, ...more });
  const sendToBuilder = (why, more = () => ({})) => {
    const task = tell(config, pr.builder ?? config.builder, 'task', pr.id, `Fix: ${pr.title}`, `Pull request ${pr.number} can't be merged yet. Fix it on the same branch.\n${why.join('\n')}`);
    sentBack(more(task));
    return '';
  };
  if (!isExpected) {
    // The person who was asked works on it.
    if (forPerson) return waits;
    // Somebody else pushed to the branch, so the review doesn't cover it any more.
    tell(config, config.reportTo, 'result', pr.id, `Changed by someone else: ${pr.title}`, `${now.html_url} holds commits that were not reviewed. A person has to decide.`, 'needs-person');
    sentBack({ late: 0, unsettled: true });
    return '';
  }
  const runs = await gh.list(`/actions/runs?head_sha=${pr.sha}`, 'workflow_runs');
  const failed = runs.filter((run) => run.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(run.conclusion));
  const why = [];
  if (now.mergeable_state === 'dirty' && !forPerson) why.push(`${config.base} moved on and the branch has conflicts now.`);
  const jobs = [];
  for (const run of failed) {
    const found = await describe(gh, run);
    why.push(found.line);
    jobs.push(...found.jobs);
  }
  // The builder can't open a log, so the task quotes it. Only this program has the token to read it.
  const withLogs = async (lines, of) => [...lines, await failureLogs(gh, of)].filter(Boolean);
  if (why.length) return sendToBuilder(await withLogs(why, jobs));
  if (!forPerson && runs.some((run) => ['cancelled', 'action_required', 'stale'].includes(run.conclusion))) {
    tell(config, config.reportTo, 'result', pr.id, `Needs a look: ${pr.title}`, `A workflow was cancelled or waits for a person: ${now.html_url}`, 'needs-person');
    sentBack();
    return '';
  }
  // Required checks are judged when all workflow runs are completed, also while GitHub still blocks the merge.
  if (!runs.length || runs.some((run) => run.status !== 'completed')) return waits;
  const open = await notGreen(config, gh, pr.sha, runs);
  if (open?.failed.length) return sendToBuilder(await withLogs(open.failed, open.jobs));
  const baseChanges = await baseChangesOf(gh, pr.number);
  if (baseChanges.some((id) => !pr.baseChanges?.includes(id))) {
    const changed = `The base branch of the pull request was changed after the review, so the review doesn't count any more. Check that the change is still right for ${config.base} and hand it over again for a new review, also when there is nothing to change.`;
    return sendToBuilder([changed], ({ id }) => ({ baseChanges, reviewFrom: id }));
  }
  // The lead hears it once, and the merge follows as soon as the setting allows it.
  const blocked = (setting) => {
    if (pr.told !== setting) {
      tell(config, config.reportTo, 'result', pr.id, `Blocked: ${pr.title}`, `${now.html_url} has to be merged with a merge commit, because its commits are kept. That isn't possible: ${setting}. It is not squashed instead.`, 'needs-person');
      save(config, { ...pr, told: setting });
    }
    return `pull request ${pr.number}: ${setting}`;
  };
  if (pr.keepCommits) {
    const problem = mergeCommitProblem(config, await gh.rest('GET', ''), await branchRules(gh, encodeURIComponent(config.base)));
    if (problem) return blocked(problem);
  } else if (keepsCommits(config, pr)) {
    // Read again in each round, because a later task can ask for it while the pull request is open.
    if (pr.told !== 'asked-too-late') {
      tell(config, config.reportTo, 'result', pr.id, `Not merged: ${pr.title}`, `${now.html_url}\n${askedTooLate(config)}`, 'needs-person');
      save(config, { ...pr, told: 'asked-too-late' });
    }
    return `pull request ${pr.number}: opened before the task asked to keep its commits`;
  }
  // Everything below leads to a merge, or tells the lead why there is none.
  if (forPerson) return waits;
  if (runs.every((run) => ['skipped', 'neutral'].includes(run.conclusion))) {
    if (pr.told !== 'all-skipped') {
      tell(config, config.reportTo, 'result', pr.id, `Not merged: ${pr.title}`, `${now.html_url} waits because every workflow run was skipped or neutral.`, 'waiting');
      save(config, { ...pr, told: 'all-skipped' });
    }
    return `pull request ${pr.number}: all workflows skipped`;
  }
  if (open) {
    // Once, and it stays in view: the merge follows as soon as the check or the rules are put right.
    if (open.stuck && pr.told !== open.stuck) {
      tell(config, config.reportTo, 'result', pr.id, `Not merged: ${pr.title}`, `${now.html_url} waits because ${open.stuck}.`, 'waiting');
      save(config, { ...pr, told: open.stuck });
    }
    return `pull request ${pr.number}: ${open.why}`;
  }
  // The rules of the repository decide too. The names above make sure that a missing rule doesn't mean no tests.
  const green = runs.some((run) => run.conclusion === 'success') && runs.every((run) => ['success', 'skipped', 'neutral'].includes(run.conclusion));
  // "behind" is a branch that the rules want up to date before the merge.
  const behind = now.mergeable_state === 'behind';
  if (!green || (now.mergeable_state !== 'clean' && !behind)) return waits;
  await fetchBase(config);
  if (pr.private && !(await askVisibility(gh))) {
    return sendToBuilder(['The change was reviewed for a private repository, and the repository is public now. Take out what is internal and hand it over again for a new review, also when there is nothing to take out.']);
  }
  if (behind || isOutdated(config, pr.sha, pr)) {
    if (await bringUpToDate(config, gh, pr)) return `pull request ${pr.number} was brought up to date with ${config.base}`;
    askForUpdate(config, pr);
    sentBack();
    return '';
  }
  try {
    await gh.rest('PUT', `/pulls/${pr.number}/merge`, { sha: pr.sha, merge_method: pr.keepCommits ? 'merge' : 'squash', commit_title: `${pr.title} (#${pr.number})`, commit_message: pr.body });
  } catch (err) {
    // Without the right to administrate, nobody can read this rule of the older branch protection before.
    if (!pr.keepCommits || err.status !== 405 || !/merge commit|linear history/i.test(err.message)) throw err;
    return blocked(`GitHub refuses merge commits for ${config.base}, so look for "Require linear history" in its branch protection`);
  }
  return '';
}

async function pass(config, gh) {
  const failures = [];
  const waiting = [];
  // Each round, so that the answer stays fresh. Without a new one the last one stays and runs out after a day.
  const tellVisibility = async (again) => {
    if (!config.visibilityFile) return;
    try {
      writeVisibility(config, await askVisibility(gh), again);
    } catch (err) {
      failures.push(`public or private: ${err.message}`);
    }
  };
  const before = readVisibility(config).again;
  await tellVisibility(before);
  const again = [];
  let round = null;
  let builders = config.builders && typeof config.builders[0] !== 'string' ? config.builders : [{ agent: config.builder, outbox: config.outbox }];
  try {
    if (config.reviewers) {
      round = teamRound(config, (id) => existsSync(join(config.state, 'handled', `${id}.json`)));
      const open = round.giveBuild();
      if (open) waiting.push(open);
    } else if (config.visibilityFile) {
      // What an earlier list left would make the fixed reviewer wait for its turn.
      rmSync(teamPath(config), { force: true });
    }
  } catch (err) {
    failures.push(`who builds and who reviews: ${err.message}`);
    // Nothing goes out while nobody can tell who may review it.
    if (config.reviewers) builders = [];
  }
  const work = builders.flatMap((from) => (existsSync(from.outbox) ? readdirSync(from.outbox).filter((f) => f.endsWith('.json')).map((file) => ({ file, from })) : []));
  for (const { file, from } of work.sort((a, b) => (a.file < b.file ? -1 : 1))) {
    try {
      if (existsSync(join(config.state, 'handled', file))) continue;
      if (round && !round.isFrom(file.replace(/\.json$/, ''), from.agent)) continue;
      const outcome = await publish(config, gh, file, from, { again, waiting, round });
      if (!outcome) continue;
      writeAtomic(join(config.state, 'handled', file), JSON.stringify({ outcome, at: new Date().toISOString() }) + '\n');
      console.log(`${new Date().toISOString()} ${file} ${outcome}`);
    } catch (err) {
      failures.push(`${file}: ${err.message}`);
    }
  }
  if (again.join() !== before.join()) await tellVisibility(again);
  for (const file of readdirSync(config.state).filter((f) => f.endsWith('.json'))) {
    try {
      const open = await follow(config, gh, JSON.parse(readFileSync(join(config.state, file), 'utf8')));
      if (open) waiting.push(open);
    } catch (err) {
      failures.push(`${file}: ${err.message}`);
    }
  }
  const state = failures.length ? 'trouble' : waiting.length ? 'waiting' : 'idle';
  beat(config, state, [...failures, ...waiting].join(' | '), round ? ['--team', JSON.stringify(round.view())] : []);
  for (const failure of failures) console.error(`loop-publish: ${failure}`);
  return failures.length;
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, once: { type: 'boolean' } } });
  if (!values.config) throw new Error('usage: loop-publish --config loop.publish.json [--once]');
  const config = loadConfig(resolve(values.config), { defaults: DEFAULTS, required: REQUIRED, paths: ['mail', 'outbox', 'verdicts', 'repo', 'state', 'tokenFile', 'reviewerTokenFile', 'visibilityFile', 'openDir'] });
  if (!config.builder && !config.builders) throw new Error(`${resolve(values.config)} lacks builder`);
  checkUiPaths(config, resolve(values.config));
  readTeam(config, resolve(values.config));
  const names = config.requiredChecks;
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string' && name.trim())) {
    throw new Error(`requiredChecks in ${values.config} has to be a list of names, for example ["test"]`);
  }
  const { askPaths, askAlways } = config;
  if (!Array.isArray(askPaths) || !askPaths.every((name) => typeof name === 'string' && cleanName(name))) {
    throw new Error(`askPaths in ${values.config} has to be a list of names or patterns, for example ["servers", "*.tf"]`);
  }
  if (typeof askAlways !== 'boolean') throw new Error(`askAlways in ${values.config} has to be true or false`);
  for (const dir of ['handled', 'closed']) mkdirSync(join(config.state, dir), { recursive: true });
  const gh = github(config);
  stopOnSignal(config);
  // The first round can take a while, for example when GitHub is slow.
  beat(config, 'working', 'Starting');
  for (;;) {
    const failures = await pass(config, gh);
    if (values.once) process.exit(failures ? 1 : 0);
    await sleep(config.pollSeconds);
  }
}

main().catch((err) => {
  console.error(`loop-publish: ${err.message}`);
  process.exit(1);
});
