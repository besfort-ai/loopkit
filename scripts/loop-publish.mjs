#!/usr/bin/env node
// Zero-dependency publisher: turns finished work from the outbox of loop-run into pull requests.
//
//   node scripts/loop-publish.mjs --config loop.publish.json [--once]
//
// Run it as its own OS user. It is the only program with the key that can push, and it treats the
// outbox as untrusted: it checks every bundle again before anything becomes public. It never merges
// past a rule. It asks GitHub to merge once the rules of the repository are met, and sends the work
// back as a follow-up task when a check or the review refuses it.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { hasSecret, writeAtomic } from './lib/files.mjs';
import { github } from './lib/github.mjs';
import { findForbidden, git, loadConfig, mail, mustGit, oneLine, sleep, tail } from './lib/proc.mjs';

const DEFAULTS = {
  base: 'main',
  forbidden: [],
  protectedPaths: ['.github/', '.claude/', 'AGENTS.md', 'CLAUDE.md'],
  testPattern: '(^|/)(tests?|testdata)/|_test\\.|\\.test\\.',
  pollSeconds: 60,
};
const REQUIRED = ['agent', 'builder', 'reportTo', 'mail', 'outbox', 'repo', 'state', 'slug', 'appId', 'installationId', 'keyFile', 'reviewAppId'];
const ID = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;
const MAX_NOTE = 64 * 1024;
const MAX_BUNDLE = 50 * 1024 * 1024;

const AUTO_MERGE = `mutation($id: ID!, $title: String!, $body: String!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, commitHeadline: $title, commitBody: $body}) { clientMutationId }
}`;

function regularFile(path, max) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > max) throw new Error(`${path} is not a file of a sane size`);
  return path;
}

function readNote(config, file) {
  const note = JSON.parse(readFileSync(regularFile(join(config.outbox, file), MAX_NOTE), 'utf8'));
  const texts = [note.title, note.summary].every((text) => typeof text === 'string' && text.trim());
  if (!ID.test(note.id) || !ID.test(note.thread) || file !== `${note.id}.json` || !texts) throw new Error(`${file} is invalid`);
  return { id: note.id, thread: note.thread, branch: `task/${note.thread}`, title: oneLine(note.title), summary: note.summary.trim() };
}

// Returns why this change may not become public, or an empty string.
function inspect(config, note, ref) {
  const base = `origin/${config.base}`;
  if (!git(config.repo, ['merge-base', base, ref]).ok) return 'it does not start from the main branch';
  const files = (filter) => mustGit(config.repo, ['diff', '--name-only', '--no-renames', '-z', `--diff-filter=${filter}`, `${base}...${ref}`]).split('\0').filter(Boolean);
  const touched = files('ACDMT').filter((file) => config.protectedPaths.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p)));
  if (touched.length) return `it changes protected files (${touched.join(', ')}), which only a person may do`;
  const removed = files('D').filter((file) => new RegExp(config.testPattern).test(file));
  if (removed.length) return `it removes tests (${removed.join(', ')})`;
  // Every commit, not only the end result: the branch is public with all its steps.
  const log = mustGit(config.repo, ['log', '-p', '--no-color', '--unified=0', '--format=+%B', `${base}..${ref}`]);
  if (hasSecret(`${log}\n${note.title}\n${note.summary}`)) return 'it contains something that looks like a secret';
  const found = findForbidden(config.forbidden, { diff: log, title: note.title, summary: note.summary, files: files('ACMT').join('\n') });
  if (found) return `it contains internal notes (${found})`;
  return '';
}

function tell(config, to, type, re, subject, body) {
  try {
    mail(config, ['send', '--to', to, '--type', type, '--re', re, '--subject', oneLine(subject)], body);
  } catch (err) {
    // A full thread means the two sides go in circles. The lead has to look at it.
    if (type !== 'task') throw err;
    mail(config, ['send', '--to', config.reportTo, '--type', 'result', '--re', re, '--subject', oneLine(`Stuck: ${subject}`)], `${err.message}\n\n${body}`);
  }
}

const prPath = (config, thread) => join(config.state, `${thread}.json`);
const save = (config, pr) => writeAtomic(prPath(config, pr.thread), JSON.stringify(pr, null, 2) + '\n');

async function publish(config, gh, note) {
  const ref = `refs/incoming/${note.branch}`;
  const bundle = regularFile(join(config.outbox, `${note.id}.bundle`), MAX_BUNDLE);
  mustGit(config.repo, ['fetch', '--quiet', 'origin', `+refs/heads/${config.base}:refs/remotes/origin/${config.base}`]);
  mustGit(config.repo, ['fetch', '--quiet', bundle, `+refs/heads/${note.branch}:${ref}`]);
  const problem = inspect(config, note, ref);
  if (problem) {
    tell(config, config.reportTo, 'result', note.id, `Not published: ${note.title}`, `The change stays on this machine because ${problem}.`);
    return 'refused';
  }
  const sha = mustGit(config.repo, ['rev-parse', ref]);
  mustGit(config.repo, ['push', '--quiet', config.remote ?? `https://github.com/${config.slug}.git`, `${ref}:refs/heads/${note.branch}`], await gh.gitEnv());

  const owner = config.slug.split('/')[0];
  const body = `${note.summary}\n\n---\nWritten and checked by automated agents.`;
  const [open] = await gh.rest('GET', `/pulls?state=open&head=${owner}:${encodeURIComponent(note.branch)}`);
  const pr = open ?? (await gh.rest('POST', '/pulls', { title: note.title, body, head: note.branch, base: config.base }));
  save(config, { number: pr.number, node: pr.node_id, thread: note.thread, id: note.id, title: open ? pr.title : note.title, body, sha });
  await mergeWhenAllowed(gh, { node: pr.node_id, number: pr.number, title: open ? pr.title : note.title, body, sha });
  return `pull request ${pr.number}`;
}

async function mergeWhenAllowed(gh, pr) {
  try {
    await gh.graphql(AUTO_MERGE, { id: pr.node, title: `${pr.title} (#${pr.number})`, body: pr.body });
  } catch (err) {
    // GitHub refuses to queue a pull request that could be merged right away.
    if (!/clean status/i.test(err.message)) throw err;
    await gh.rest('PUT', `/pulls/${pr.number}/merge`, { sha: pr.sha, merge_method: 'squash', commit_title: `${pr.title} (#${pr.number})`, commit_message: pr.body });
  }
}

async function follow(config, gh, pr) {
  const now = await gh.rest('GET', `/pulls/${pr.number}`);
  const finish = () => renameSync(prPath(config, pr.thread), join(config.state, 'closed', `${pr.thread}-${pr.number}.json`));
  if (now.merged || now.state === 'closed') {
    const what = now.merged ? 'Merged' : 'Closed without merging';
    tell(config, config.reportTo, 'result', pr.id, `${what}: ${pr.title}`, now.html_url);
    finish();
    return;
  }
  const sentBack = pr.sentBack === now.head.sha;
  if (sentBack) return;
  let why = '';
  if (now.mergeable_state === 'dirty') why = `${config.base} moved on and the branch has conflicts now.`;
  const refused = (await gh.checks(now.head.sha)).filter((check) => check.done && !check.ok);
  for (const check of refused) {
    // Only the review app's text is passed on. Everyone else's could carry instructions.
    const text = check.app === config.reviewAppId ? `\n${tail(check.text)}` : ` See ${check.url}`;
    why += `\n${check.name} refused it.${text}`;
  }
  if (!why) return;
  tell(config, config.builder, 'task', pr.id, `Fix: ${pr.title}`, `Pull request ${pr.number} can't be merged yet. Fix it on the same branch.\n${why.trim()}`);
  save(config, { ...pr, sentBack: now.head.sha });
}

async function pass(config, gh) {
  const failures = [];
  const files = existsSync(config.outbox) ? readdirSync(config.outbox).filter((f) => f.endsWith('.json')).sort() : [];
  for (const file of files) {
    try {
      const note = readNote(config, file);
      if (existsSync(join(config.state, 'handled', file))) continue;
      const outcome = await publish(config, gh, note);
      writeAtomic(join(config.state, 'handled', file), JSON.stringify({ outcome, at: new Date().toISOString() }) + '\n');
      console.log(`${new Date().toISOString()} ${note.id} ${outcome}`);
    } catch (err) {
      failures.push(`${file}: ${err.message}`);
    }
  }
  for (const file of readdirSync(config.state).filter((f) => f.endsWith('.json'))) {
    try {
      await follow(config, gh, JSON.parse(readFileSync(join(config.state, file), 'utf8')));
    } catch (err) {
      failures.push(`${file}: ${err.message}`);
    }
  }
  mail(config, ['beat', '--state', failures.length ? 'trouble' : 'idle', '--note', oneLine(failures.join(' | '))]);
  for (const failure of failures) console.error(`loop-publish: ${failure}`);
  return failures.length;
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, once: { type: 'boolean' } } });
  if (!values.config) throw new Error('usage: loop-publish --config loop.publish.json [--once]');
  const config = loadConfig(resolve(values.config), { defaults: DEFAULTS, required: REQUIRED, paths: ['mail', 'outbox', 'repo', 'state', 'keyFile'] });
  for (const dir of ['handled', 'closed']) mkdirSync(join(config.state, dir), { recursive: true });
  const gh = github(config);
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
