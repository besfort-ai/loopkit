// Several agents for one repository: who gets a task, who gets a review, and who never does.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { choose, writersOf } from '../scripts/lib/team.mjs';
import { killLeftovers } from './leftovers.mjs';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const HOUR = 3600;

// A stand-in for Claude. Each agent has a home and a plan of its own. "limit" is in how many seconds its limit ends.
const FAKE = `#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
const at = (name) => process.env.HOME + '/' + name;
const plan = JSON.parse(readFileSync(at('plan.json'), 'utf8'));
const step = plan.shift() ?? {};
writeFileSync(at('plan.json'), JSON.stringify(plan));
appendFileSync(at('calls.jsonl'), JSON.stringify({ prompt: readFileSync(0, 'utf8'), args: process.argv, files: readdirSync('.') }) + '\\n');
for (const [file, text] of Object.entries(step.write ?? {})) writeFileSync(file, text);
if (step.run) execSync(step.run, { stdio: 'ignore' });
const say = (event) => console.log(JSON.stringify(event));
if (step.week !== undefined) say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 1 - step.week / 100 } });
if (step.limit) say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Date.now() / 1000 + step.limit } });
if (step.limit || step.outage) say({ type: 'result', is_error: true, terminal_reason: 'api_error', total_cost_usd: step.cost ?? 0, result: 'try again later' });
else if (step.fail) say({ type: 'result', is_error: true, total_cost_usd: 1, result: step.fail });
else say({ type: 'result', is_error: false, subtype: 'success', total_cost_usd: 1, structured_output: step.answer });
`;

const build = (text = 'hi\n', more = {}) => ({ write: { 'new.txt': text }, answer: { state: 'done', title: 'Add the file', publicText: 'Added it.', workNotes: '', forPerson: '' }, ...more });
const refuse = (more = {}) => ({ answer: { approve: false, summary: 'Broken.', findings: [{ file: 'new.txt', problem: 'Loses data', blocking: true }] }, ...more });

// Every program runs one round at a time, so each step of a test says who does what.
function setup(t, plans = {}, { builders = ['app', 'second'], reviewers = ['rev', 'second'], teams = { app: builders } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-team-'));
  const services = [];
  t.after(async () => {
    // SIGTERM first, so that a program can end what it started itself.
    for (const child of services) {
      const gone = new Promise((over) => child.once('close', over));
      if (!child.kill('SIGTERM')) continue;
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      await gone;
      clearTimeout(force);
    }
    killLeftovers(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const at = (...parts) => join(dir, ...parts);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: at(cwd), encoding: 'utf8' }).trim();
  const write = (name, data) => {
    mkdirSync(dirname(at(name)), { recursive: true });
    writeFileSync(at(name), JSON.stringify(data));
  };
  const read = (name) => JSON.parse(readFileSync(at(name), 'utf8'));
  mkdirSync(at('seed'));
  git('seed', 'init', '-q', '-b', 'main');
  writeFileSync(at('seed', 'README.md'), 'hello\n');
  git('seed', 'add', '-A');
  git('seed', 'commit', '-qm', 'first');
  git('.', 'clone', '-q', '--bare', 'seed', 'origin');
  writeFileSync(at('claude.mjs'), FAKE);
  chmodSync(at('claude.mjs'), 0o755);
  writeFileSync(at('token'), 'tok\n');
  const common = { claude: at('claude.mjs'), pollSeconds: 60, visibilityFile: 'visibility/v.json' };
  const agents = [...new Set(['app', ...builders, ...reviewers])];
  for (const agent of agents) {
    write(`${agent}/plan.json`, plans[agent] ?? []);
    mkdirSync(at(agent, 'verdicts'));
    for (const clone of ['build', 'rev']) git('.', 'clone', '-q', 'origin', `${agent}/${clone}`);
    git(`${agent}/build`, 'config', 'user.name', 'test');
    git(`${agent}/build`, 'config', 'user.email', 'test@example.com');
    write(`${agent}.run.json`, { ...common, agent, reportTo: 'lead', mail: 'mail', repo: `${agent}/build`, work: `${agent}/work`, outbox: `${agent}/outbox`, minFreeGb: 0, retrySeconds: 600 });
    write(`${agent}.review.json`, { ...common, outbox: 'app/outbox', verdicts: `${agent}/verdicts`, repo: `${agent}/rev`, work: `${agent}/revwork`, onlyAssigned: true });
  }
  git('.', 'clone', '-q', '--bare', 'origin', 'pub.git');
  // Nobody answers there, so whatever would go out ends with an error.
  const fixed = { api: 'http://127.0.0.1:1', slug: 'o/r', tokenFile: 'token', agent: 'github', builder: 'app', reportTo: 'lead', mail: 'mail', outbox: 'app/outbox', verdicts: 'rev/verdicts', repo: 'pub.git', state: 'state', remote: at('origin'), visibilityFile: common.visibilityFile };
  const lists = { builders: builders.map((agent) => ({ agent, outbox: `${agent}/outbox` })), reviewers: reviewers.map((agent) => ({ agent, verdicts: `${agent}/verdicts` })) };
  write('publish.json', { ...fixed, ...lists });
  const mailRaw = (args, input = '') => spawnSync(process.execPath, [join(scripts, 'loop-mail.mjs'), ...args, '--root', at('mail')], { input, encoding: 'utf8' });
  const mail = (args, input) => {
    const res = mailRaw(args, input);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  mail(['init', '--agents', ['lead', 'github', ...agents].join(), '--task-from', 'lead,github']);
  write('mail/mail.json', { ...read('mail/mail.json'), teams });
  const run = (program, config, home) => {
    const env = { PATH: process.env.PATH, HOME: at(home) };
    const res = spawnSync(process.execPath, [join(scripts, program), '--config', at(config), '--once'], { env, encoding: 'utf8', timeout: 60_000 });
    return `${res.stdout}${res.stderr}`;
  };
  const s = {
    at, git, mail, mailRaw, write, read, fixed, lists, services,
    task: (subject = 'Add new.txt', body = 'Please add it.', ...more) => mail(['send', '--as', 'lead', '--to', 'app', '--type', 'task', '--subject', subject, ...more], body).id,
    build: (agent) => run('loop-run.mjs', `${agent}.run.json`, agent),
    review: (agent) => run('loop-review.mjs', `${agent}.review.json`, agent),
    publish: () => run('loop-publish.mjs', 'publish.json', 'state'),
    calls: (agent) => (existsSync(at(agent, 'calls.jsonl')) ? readFileSync(at(agent, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : []),
    team: () => read('visibility/v.team.json'),
    beat: () => mail(['status']).agents.github.beat,
    card: (agent, kind = 'outbox') => read(`${agent}/${kind}/agent.card`),
    messages: (type) => mail(['all']).messages.filter((msg) => msg.type === type),
    // Says for an agent, as one of its other programs would, until when it is at its limit and what is left.
    know: (agent, { limit, week }) => {
      const now = Date.now();
      if (limit !== undefined) write(`${agent}/.claude/loopkit/limit.json`, { at: now, until: limit && new Date(now + limit * 1000).toISOString() });
      if (week !== undefined) write(`${agent}/.claude/loopkit/week.json`, { at: now, left: week, until: now + HOUR * 1000 });
    },
    // One of its programs for another repository.
    elsewhere: (agent, data) => write(`${agent}/.claude/loopkit/programs/0.json`, { running: false, want: null, ...data, at: Date.now() }),
    // All builders ask, the publisher chooses.
    give: () => {
      const logs = builders.map((agent) => s.build(agent));
      return [...logs, s.publish()].join('\n');
    },
    // The reviewers hear their names, show a sign of life, and one of them gets the change.
    giveReview: () => {
      s.publish();
      for (const agent of reviewers) s.review(agent);
      return s.publish();
    },
  };
  return s;
}

test('another agent takes the task when the first one is at its limit, and never reviews it', async (t) => {
  const s = setup(t, { second: [build(), build('better\n')], rev: [refuse()] });
  s.know('app', { limit: HOUR, week: 90 });
  s.know('second', { week: 10 });
  s.know('rev', { week: 5 });
  const id = s.task();
  s.give();
  assert.deepEqual(s.team().build, { id, agent: 'second' });
  assert.deepEqual(s.beat().team.work, [{ id, kind: 'build', agent: 'second' }]);
  assert.ok(Date.parse(s.beat().team.limits.app) > Date.now() + 50 * 60_000, 'until when it is at its limit');
  s.build('app');
  assert.equal(s.calls('app').length, 0);
  s.build('second');
  assert.equal(s.calls('second').length, 1);
  assert.equal(s.mail(['status']).agents.second.done, 1);
  assert.equal(s.messages('result')[0].from, 'second');

  // It has more left than the other reviewer, but it wrote the change.
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'rev');
  assert.deepEqual(s.beat().team.work, [{ id, kind: 'review', agent: 'rev' }]);
  s.review('second');
  assert.equal(s.calls('second').length, 1);
  s.review('rev');
  s.publish();
  const fix = s.messages('task').at(-1);
  assert.match(fix.subject, /^Fix: /);
  assert.equal(fix.to, 'app');

  // The branch is with the agent that began, so the correction goes there too, also when the first one is free again.
  s.know('app', { limit: 0 });
  s.give();
  assert.deepEqual(s.team().build, { id: fix.id, agent: 'second' });
  s.build('second');
  assert.match(s.calls('second')[1].prompt, /Loses data/);
  s.giveReview();
  const turn = s.team().reviews[fix.id];
  assert.equal(turn.agent, 'rev');
  assert.equal(turn.followUp, true, 'a correction may be a little larger');
});

test('the most urgent task goes first, one at a time, to the agent with the most left', async (t) => {
  const s = setup(t, { second: [build()] });
  s.know('app', { week: 20 });
  s.know('second', { week: 60 });
  s.task('Later');
  const urgent = s.task('Now', 'Please.', '--priority', '7');
  s.give();
  assert.deepEqual(s.team().build, { id: urgent, agent: 'second' });
  // A restart of the publisher, and an agent that asks again, change nothing.
  s.know('second', { limit: HOUR });
  s.build('app');
  s.publish();
  assert.deepEqual(s.team().build, { id: urgent, agent: 'second' });
  s.mail(['claim', urgent, '--as', 'second']);
  s.build('app');
  s.publish();
  assert.equal(s.team().build, null, 'one build at a time');
  assert.equal(s.calls('app').length, 0);
  assert.deepEqual(s.beat().team.work, [{ id: urgent, kind: 'build', agent: 'second' }]);
  const second = s.mailRaw(['claim', urgent, '--as', 'app', '--resume']);
  assert.equal(second.status, 3);
  assert.match(second.stderr, /belongs to second/);
});

test('an agent with several repositories asks for the most urgent task of all, and only when it is free', async (t) => {
  const s = setup(t);
  s.task('Here', 'Please.', '--priority', '5');
  const wants = (data) => {
    s.elsewhere('app', data);
    s.build('app');
    return Boolean(s.card('app').wants);
  };
  const other = (priority, since = Date.now()) => ({ want: { id: '20200101T000000000Z-00000000', priority, since } });
  assert.equal(wants({}), true);
  assert.equal(wants(other(6)), false);
  assert.equal(wants(other(5)), false, 'the older one of two');
  assert.equal(wants(other(4)), true);
  assert.equal(wants(other(6, Date.now() - HOUR * 1000)), true, 'nobody hands out work there');
  assert.equal(wants({ running: true }), false);
  assert.equal(s.card('app').busy, true);
});

test('a task waits while nobody can take it, and the status says for whom', async (t) => {
  const s = setup(t);
  const id = s.task();
  for (const agent of ['app', 'second']) s.know(agent, { limit: HOUR });
  s.give();
  assert.equal(s.team().build, null);
  assert.match(s.beat().note, /for app \(at its limit/);
  assert.deepEqual(Object.keys(s.beat().team.limits).sort(), ['app', 'second']);
  s.know('second', { limit: 0 });
  s.give();
  assert.deepEqual(s.team().build, { id, agent: 'second' });

  // Then somebody takes this agent out. What it finished stays finished, and nobody else can go on with its branch.
  s.write(`mail/receipts/second/${id}.json`, { state: 'parked', attempts: 1, at: new Date().toISOString() });
  s.know('app', { limit: 0 });
  s.mail(['send', '--as', 'lead', '--to', 'app', '--type', 'task', '--re', id, '--subject', 'Go on']);
  s.write('mail/mail.json', { ...s.read('mail/mail.json'), teams: { app: ['app', 'rev'] } });
  s.write('publish.json', { ...s.fixed, ...s.lists, builders: ['app', 'rev'].map((agent) => ({ agent, outbox: `${agent}/outbox` })) });
  assert.deepEqual(s.mail(['inbox', '--as', 'app']).messages.map((msg) => msg.subject), ['Go on']);
  s.build('app');
  s.publish();
  assert.equal(s.team().build, null);
  assert.match(s.beat().note, /for second, which has its/);
});

test('without a known rest of the week the order in the settings counts, and that is said once', async (t) => {
  const s = setup(t);
  s.know('second', { week: 90 });
  const id = s.task();
  assert.equal(s.give().match(/what is left of the week is not known/g).length, 1);
  assert.deepEqual(s.team().build, { id, agent: 'app' });
});

test('running side by side, the agents do every task once and one after the other', async (t) => {
  const s = setup(t, { app: [build('1\n'), build('2\n'), build('3\n')], second: [build('1\n'), build('2\n'), build('3\n')] });
  s.know('app', { week: 50 });
  s.know('second', { week: 50 });
  const ids = ['One', 'Two', 'Three'].map((subject) => s.task(subject));
  for (const [program, name, home] of [['loop-run.mjs', 'app.run.json', 'app'], ['loop-run.mjs', 'second.run.json', 'second'], ['loop-publish.mjs', 'publish.json', 'state']]) {
    s.write(name, { ...s.read(name), pollSeconds: 0.2 });
    s.services.push(spawn(process.execPath, [join(scripts, program), '--config', s.at(name)], { env: { PATH: process.env.PATH, HOME: s.at(home) }, stdio: 'ignore' }));
  }
  const tasks = () => s.messages('task').filter(({ id }) => ids.includes(id));
  for (const end = Date.now() + 90_000; !tasks().every((msg) => msg.receipt?.state === 'done'); ) {
    assert.ok(Date.now() < end, JSON.stringify(tasks()));
    assert.ok(tasks().filter((msg) => msg.receipt?.state === 'claimed').length < 2, 'one build at a time');
    await new Promise((over) => setTimeout(over, 100));
  }
  assert.equal(s.calls('app').length + s.calls('second').length, 3);
  assert.deepEqual(tasks().map((msg) => msg.receipt.attempts), [1, 1, 1]);
});

test('work that somebody else did is refused and noted', async (t) => {
  const s = setup(t, { app: [build()] });
  const id = s.task();
  s.give();
  s.build('app');
  mkdirSync(s.at('second', 'outbox'), { recursive: true });
  for (const end of ['json', 'bundle']) writeFileSync(s.at('second', 'outbox', `${id}.${end}`), readFileSync(s.at('app', 'outbox', `${id}.${end}`)));
  rmSync(s.at('app', 'outbox', `${id}.json`));
  assert.match(s.giveReview(), /refused what second handed over/);
  assert.deepEqual(s.team().reviews, {});
});

test('a change whose note names another thread is refused, so nobody who worked on its task reviews it', async (t) => {
  const s = setup(t, { app: [build()], second: [build('better\n')] }, { reviewers: ['app', 'rev'] });
  s.know('app', { week: 90 });
  s.know('second', { week: 10 });
  s.know('rev', { week: 5 });
  const elsewhere = s.task('Something else');
  s.mail(['claim', elsewhere, '--as', 'second']);
  s.mail(['finish', elsewhere, '--as', 'second', '--state', 'done']);
  const first = s.task();
  s.give();
  s.build('app');
  const { id } = s.mail(['send', '--as', 'github', '--to', 'app', '--type', 'task', '--re', first, '--subject', 'Fix it'], 'Please.');
  s.mail(['claim', id, '--as', 'second']);
  s.mail(['finish', id, '--as', 'second', '--state', 'done']);
  // Only the fix is left to review.
  s.write(`state/handled/${first}.json`, { outcome: 'sent back' });
  mkdirSync(s.at('second', 'outbox'), { recursive: true });
  writeFileSync(s.at('second', 'outbox', `${id}.bundle`), readFileSync(s.at('app', 'outbox', `${first}.bundle`)));
  const handOver = (thread) => s.write(`second/outbox/${id}.json`, { ...s.read(`app/outbox/${first}.json`), id, thread });

  // The thread of another task, the id of the fix itself, and one that the mailbox doesn't know.
  for (const thread of [elsewhere, id, '20260101T000000000Z-0123abcd']) {
    handOver(thread);
    const log = s.giveReview();
    assert.match(log, new RegExp(`${id} refused what second handed over, because its note names another thread than the task`));
    assert.doesNotMatch(log, new RegExp(`loop-publish: ${id}`), 'refused, and no trouble in each round');
    assert.deepEqual(s.team().reviews, {});
    s.review('app');
    assert.equal(s.calls('app').length, 1, 'only its own build');
    assert.ok(!existsSync(s.at('state', 'handled', `${id}.json`)));
    assert.equal(s.git('origin', 'branch', '--list', 'task/*'), '', 'nothing is published');
  }

  handOver(first);
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'rev', 'with the right thread the other reviewer gets it');
});

test('a review waits when everybody left is at the limit or wrote the change, and nobody left is said once', async (t) => {
  const s = setup(t, { app: [build()], second: [refuse()] }, { reviewers: ['app', 'second'] });
  const id = s.task();
  s.give();
  s.build('app');
  s.know('second', { limit: HOUR });
  s.giveReview();
  assert.deepEqual(s.team().reviews, {});
  s.write('publish.json', { ...s.fixed, ...s.lists, reviewers: [s.lists.reviewers[0]] });
  s.publish();
  s.publish();
  const asked = s.messages('result').filter((msg) => msg.outcome === 'needs-person');
  assert.equal(asked.length, 1);
  assert.match(asked[0].body, /app wrote it, and nobody else is in the list of reviewers/);
  s.review('app');
  assert.equal(s.calls('app').length, 1);
  s.write('publish.json', { ...s.fixed, ...s.lists });
  s.know('second', { limit: 0 });
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'second');
  s.review('second');
  s.publish();
  assert.match(s.messages('task').at(-1).body, /Loses data/);
});

test('only a yes or no of the reviewer whose turn it is counts', async (t) => {
  const s = setup(t, { app: [build()] }, { reviewers: ['rev', 'third'] });
  const id = s.task();
  s.give();
  s.build('app');
  s.giveReview();
  const { digest, agent } = s.team().reviews[id];
  assert.equal(agent, 'rev');
  s.write(`third/verdicts/${id}.json`, { digest, approve: false, text: 'No.' });
  s.publish();
  assert.equal(s.messages('task').length, 1);
  assert.equal(s.team().reviews[id].agent, 'rev');
});

test('a run tells what it learns about the limit and the week, and an outage is no limit', async (t) => {
  const s = setup(t, { app: [build('hi\n', { week: 40 })], rev: [{ outage: true }, { limit: 300 }, refuse()] });
  const id = s.task();
  s.give();
  s.build('app');
  s.build('app');
  assert.equal(Math.round(s.card('app').weekLeft), 40);
  s.giveReview();
  s.review('rev');
  assert.equal(s.card('rev', 'verdicts').limitedUntil, '', 'the outage before');
  s.review('rev');
  s.publish();
  assert.equal(s.team().reviews[id].agent, 'rev', 'a limit that ends soon is waited out');
  s.review('rev');
  assert.ok(existsSync(s.at('rev', 'verdicts', `${id}.json`)));
  assert.match(s.read('rev/.claude/loopkit/limit.json').until, /^$/, 'over after an answer');
});

test('one fixed pair works as before, also after a list was taken out', async (t) => {
  const s = setup(t, { app: [build()], rev: [refuse()] }, { builders: ['app'], reviewers: ['rev'], teams: null });
  s.write('visibility/v.team.json', { reviewers: { third: '/nowhere' }, reviews: {} });
  s.write('publish.json', s.fixed);
  s.write('rev.review.json', { ...s.read('rev.review.json'), onlyAssigned: false });
  s.task();
  s.build('app');
  assert.equal(s.calls('app').length, 1);
  assert.ok(!existsSync(s.at('app', 'outbox', 'agent.card')));
  s.publish();
  assert.ok(!existsSync(s.at('visibility', 'v.team.json')));
  s.review('rev');
  s.publish();
  assert.match(s.messages('task').at(-1).body, /Loses data/);
  assert.equal(s.beat().team, undefined);
});

test('several reviewers work with one builder, without any change to its settings', async (t) => {
  const s = setup(t, { app: [build()] }, { builders: ['app'], teams: null });
  s.write('publish.json', { ...s.fixed, verdicts: undefined, reviewers: s.lists.reviewers });
  const id = s.task();
  s.build('app');
  assert.equal(s.review('second'), '', 'nothing before the publisher has named it');
  s.know('rev', { limit: HOUR });
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'second');
});

test('nothing goes out while the settings and the mailbox name different builders', async (t) => {
  const s = setup(t, { app: [build()] }, { teams: null });
  s.task();
  s.build('app');
  assert.match(s.publish(), /builders names app, second, and mail.json lets app work on the tasks of app/);
  assert.ok(!existsSync(s.at('visibility', 'v.team.json')));
  const broken = [
    [{ reviewers: undefined }, /needs reviewers and visibilityFile/],
    [{ visibilityFile: '' }, /needs reviewers and visibilityFile/],
    [{ reviewers: [{ agent: 'rev' }] }, /reviewers has to be a list like/],
    [{ builders: [s.lists.builders[0], s.lists.builders[0]] }, /names an agent or a folder twice/],
    [{ builders: [s.lists.builders[1]] }, /builders has to name app too/],
    [{ builders: undefined, reviewers: undefined, verdicts: '' }, /lacks verdicts/],
    [{ takeoverMinutes: '10' }, /takeoverMinutes must be a number of 0 or more/],
    [{ builders: [{ ...s.lists.builders[0], fallback: 'yes' }, s.lists.builders[1]] }, /fallback in builders has to be true or false/],
    [{ reviewers: [{ ...s.lists.reviewers[0], fallback: 1 }] }, /fallback in reviewers has to be true or false/],
  ];
  for (const [change, message] of broken) {
    s.write('publish.json', { ...s.fixed, ...s.lists, ...change });
    assert.match(s.publish(), message);
  }
});

test('the mailbox: a correction is as urgent as its task, and only a task has a priority', (t) => {
  const s = setup(t);
  const id = s.task('Now', 'Please.', '--priority', '7');
  const { id: fix } = s.mail(['send', '--as', 'github', '--to', 'app', '--type', 'task', '--re', id, '--subject', 'Fix it']);
  assert.equal(s.mail(['inbox', '--as', 'second']).messages.find((msg) => msg.id === fix).priority, 7);
  for (const args of [['--type', 'question', '--priority', '7'], ['--type', 'task', '--priority', '10'], ['--type', 'task', '--priority', '']]) {
    assert.match(s.mailRaw(['send', '--as', 'lead', '--to', 'app', '--subject', 'x', ...args]).stderr, /only for type task, from 0 to 9/);
  }
  assert.equal(s.mailRaw(['claim', id, '--as', 'rev']).status, 2, 'only who shares the tasks');
  s.write('mail/mail.json', { ...s.read('mail/mail.json'), teams: { app: ['second'] } });
  assert.match(s.mailRaw(['status']).stderr, /mail.json is invalid/);
});

test('the choice: nothing to do, then the most left in the week, then the order', () => {
  const card = (agent, more = {}) => ({ agent, away: false, limitedUntil: '', busy: false, weekLeft: 50, ...more });
  assert.equal(choose([card('a', { busy: true, weekLeft: 90 }), card('b')]).agent, 'b');
  assert.equal(choose([card('a'), card('b', { weekLeft: 60 })]).agent, 'b');
  assert.equal(choose([card('a'), card('b')]).agent, 'a');
  assert.equal(choose([card('a', { away: true }), card('b', { limitedUntil: 'x' }), card('c', { busy: true })]).agent, 'c');
  assert.equal(choose([card('a', { away: true })]), undefined);
});

test('who wrote a change: also everybody who worked on what it goes on from', () => {
  const [one, two, gone] = ['1', '2', '3'].map((n) => `2026010${n}T000000000Z-0000000${n}`);
  const task = (thread, agent, body = '') => ({ id: thread, thread, type: 'task', to: 'app', body, receipt: agent && { state: 'done', agent } });
  const messages = [task(one, 'second'), task(two, undefined, `Continue-from: task/${one}`)];
  assert.deepEqual(writersOf(messages, two, 'app'), ['second']);
  assert.deepEqual(writersOf([task(two, 'third', `Continue-from: task/${one}`), messages[0]], two, 'app'), ['third', 'second']);
  assert.deepEqual(writersOf([task(two, undefined, `Continue-from: task/${gone}`)], two, 'app'), ['app']);
  const parked = { ...task(one, 'second'), receipt: { state: 'parked', agent: 'second', prior: ['third', 'app'], untouched: true } };
  assert.deepEqual(writersOf([parked], one, 'app'), ['third', 'app', 'second'], 'the last one did nothing');
});

// Somebody hits the limit in the middle of a build, after a first file. "second" is asked next.
const half = { write: { 'part.txt': 'half\n' }, limit: HOUR, cost: 2 };
function hitLimit(t, plans = {}, options, { before = () => {}, body } = {}) {
  const s = setup(t, { app: [half], ...plans }, options);
  s.know('app', { week: 90 });
  s.know('second', { week: 10 });
  before(s);
  const id = s.task('Add new.txt', body);
  s.give();
  assert.equal(s.team().build.agent, 'app');
  return { s, id };
}

test('a build that meets a usage limit goes on with another agent from the files that are there', async (t) => {
  // Git sees a second change with the same size and in the same second only with care.
  const quick = { ...half, run: 'echo half > same.txt && git add same.txt && echo more > same.txt && sleep 1.1' };
  const { s, id } = hitLimit(t, { app: [quick], second: [build('hi\n', { run: 'git diff --cached --name-only > staged.log && rm staged.log' })], rev: [refuse()] });
  s.build('app');
  assert.ok(!existsSync(s.at('app', 'work', id)));
  assert.equal(s.messages('task')[0].receipt.state, 'released');
  s.give();
  assert.ok(Date.parse(s.beat().team.limits.app) > Date.now() + 50 * 60_000);
  assert.deepEqual(s.team().build, { id, agent: 'second', releases: 1, takeovers: 1, savedIn: s.at('app', 'outbox') });
  assert.deepEqual(s.beat().team.work, [{ id, kind: 'build', agent: 'second', prior: ['app'] }]);
  s.build('app');
  assert.equal(s.calls('app').length, 1);
  s.build('second');
  const [call] = s.calls('second');
  assert.ok(call.files.includes('part.txt'));
  assert.match(call.prompt, /Its changes are still here/);
  assert.equal(call.args[call.args.indexOf('--max-budget-usd') + 1], '3.00', 'what the first one spent counts');
  const { receipt } = s.messages('task')[0];
  assert.deepEqual([receipt.state, receipt.agent, receipt.costUsd, receipt.prior], ['done', 'second', 3, ['app']]);
  assert.equal(s.git('second/build', 'show', `task/${id}:part.txt`), 'half');
  assert.equal(s.git('second/build', 'show', `task/${id}:same.txt`), 'more');
  assert.equal(s.git('second/build', 'log', '--format=%s', `task/${id}`), 'Add the file\nfirst', 'the saved commit is no part of it');

  // Both wrote it, so only the third agent reviews it. The correction goes to the one with the newest branch.
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'rev');
  s.review('rev');
  s.publish();
  s.know('app', { limit: 0 });
  s.give();
  assert.equal(s.team().build.agent, 'second');
});

test('the time, the cost and the model of a task move along when another agent takes it over', async (t) => {
  // All the money of the task is spent, so the second agent parks it without a call of its own.
  const { s, id } = hitLimit(t, { app: [{ ...half, cost: 5 }] }, {}, { before: (s) => s.write('app.run.json', { ...s.read('app.run.json'), model: 'opus' }) });
  s.build('app');
  const path = `app/outbox/${id}.saved`;
  const saved = s.read(path);
  assert.equal(saved.startedAt, s.read(`mail/receipts/app/${id}.json`).since);
  s.write(path, { ...saved, startedAt: new Date(Date.parse(saved.startedAt) - 30 * 60_000).toISOString() });
  s.give();
  s.build('second');
  assert.equal(s.calls('second').length, 0);
  const { minutes, ...took } = s.messages('result')[0].took;
  assert.deepEqual(took, { attempts: 1, costUsd: 5, model: 'opus', lines: 1 });
  assert.ok(minutes >= 30 && minutes < 35, String(minutes));
});

test('a cost or a start that the first agent did not know stays not known after a takeover', async (t) => {
  const { s, id } = hitLimit(t, { second: [build()] });
  s.write(`app/work/${id}.state.json`, { costUsd: 0, lastFailure: '', costUnknown: true });
  s.build('app');
  const path = `app/outbox/${id}.saved`;
  const { startedAt, ...saved } = s.read(path);
  s.write(path, saved);
  s.give();
  s.build('second');
  assert.deepEqual(s.messages('result')[0].took, { attempts: 1, model: 'sonnet', lines: 2 });
});

test('a merge, work to go on from and the words of the review move along too', async (t) => {
  const { s, id: old } = hitLimit(t, { app: [{ ...half, limit: 0, answer: { state: 'parked', title: 'Stuck', publicText: 'No.', workNotes: '', forPerson: '' } }], second: [build(), { ...half, write: { 'part.txt': 'more\n' } }] });
  s.build('app');
  const id = s.task('Go on', `Continue-from: task/${old}`);
  s.give();
  // Main moves on after the task has begun, and the agent merges it.
  writeFileSync(s.at('seed', 'more.txt'), 'more\n');
  s.git('seed', 'add', '-A');
  s.git('seed', 'commit', '-qm', 'more');
  s.write('app/plan.json', [{ write: { 'part.txt': 'half\n' }, limit: HOUR, run: `git -C ${s.at('seed')} push -q ${s.at('origin')} main && git fetch -q origin && git merge -q --no-commit --no-ff origin/main` }, build()]);
  s.build('app');
  s.give();
  assert.equal(s.team().build.agent, 'second');
  s.build('second');
  const [call] = s.calls('second');
  assert.match(call.prompt, new RegExp(`local branch task/${old}, commit ${s.git('app/build', 'rev-parse', `task/${old}`)}`));
  for (const file of ['part.txt', 'more.txt']) assert.ok(call.files.includes(file), file);
  assert.match(s.git('second/build', 'log', '-1', '--format=%P', `task/${id}`), new RegExp(s.git('seed', 'rev-parse', 'main')), 'it is still a merge');

  // The correction begins where the newest branch is, and comes back with it to the first agent.
  s.mail(['send', '--as', 'github', '--to', 'app', '--type', 'task', '--re', id, '--subject', 'Fix it'], 'Loses data');
  s.know('app', { limit: 0 });
  s.give();
  assert.equal(s.team().build.agent, 'second');
  s.build('second');
  s.give();
  assert.equal(s.team().build.agent, 'app');
  s.build('app');
  const last = s.calls('app').at(-1);
  assert.match(last.prompt, /Loses data/);
  assert.ok(last.files.includes('new.txt'));
  assert.equal(s.git('app/build', 'show', `task/${id}:part.txt`), 'more');
  assert.equal(s.messages('task').at(-1).receipt.state, 'done');
});

test('commits that the branch to go on from got in the meantime stay on it', async (t) => {
  const stuck = { write: { 'draft.txt': 'one\n' }, answer: { state: 'parked', title: 'Stuck', publicText: 'No.', workNotes: '', forPerson: '' } };
  const cut = { ...half, cost: 0 };
  const { s, id: old } = hitLimit(t, { app: [stuck, cut, build('follow-up\n'), cut], second: [build()] });
  const branch = `task/${old}`;
  const tip = (agent) => s.git(`${agent}/build`, 'rev-parse', branch);
  s.build('app');
  const first = tip('app');
  s.git('second/build', 'fetch', '-q', s.at('app', 'build'), `${branch}:${branch}`);
  const id = s.task('Go on', `Continue-from: ${branch}`);
  s.give();
  s.build('app');
  assert.equal(s.messages('task').find((msg) => msg.id === id).receipt.state, 'released');

  // Something more urgent adds a commit to that branch before the task goes on.
  s.mail(['send', '--as', 'github', '--to', 'app', '--type', 'task', '--re', old, '--priority', '9', '--subject', 'Fix it first'], 'Please.');
  s.know('app', { limit: 0 });
  s.give();
  s.build('app');
  const newer = tip('app');
  assert.notEqual(newer, first);
  assert.equal(s.git('app/build', 'show', `${branch}:new.txt`), 'follow-up');
  s.give();
  assert.deepEqual([s.team().build.id, s.team().build.agent], [id, 'app']);
  s.build('app');
  assert.match(s.calls('app')[3].prompt, new RegExp(`local branch ${branch}, commit ${newer}`));
  assert.equal(tip('app'), newer);

  // An agent whose copy of the branch is only older gets the new commit.
  assert.equal(tip('second'), first);
  s.give();
  assert.deepEqual([s.team().build.id, s.team().build.agent], [id, 'second']);
  s.build('second');
  assert.equal(tip('second'), newer);
  assert.match(s.calls('second')[0].prompt, new RegExp(`local branch ${branch}, commit ${newer}`));
});

test('files with a merge conflict still count as not solved for every agent that goes on', async (t) => {
  // Says what git knows about the conflicts, and whether the content of each side is there.
  const look = { limit: HOUR, run: 'git status --porcelain > ~/status; git ls-files -u | cut -d" " -f2 | git cat-file --batch-check > ~/sides' };
  const own = build('ours\n', { run: 'git mv list.txt a.txt && sed -i s/1/one/ a.txt' });
  const solve = 'printf "both\\n" > new.txt && git rm -qf --ignore-unmatch list.txt a.txt && git add new.txt b.txt';
  const main = (s, ...commands) => {
    execFileSync('sh', ['-ec', commands.join('\n')], { cwd: s.at('seed') });
    s.git('seed', 'add', '-A');
    s.git('seed', 'commit', '-qm', 'more');
    s.git('seed', 'push', '-q', s.at('origin'), 'main');
  };
  const before = (s) => main(s, 'seq 9 > list.txt');
  const { s, id } = hitLimit(t, { app: [own, { ...look, run: `${look.run}; echo more | tee -a a.txt >> b.txt` }, { ...build(), write: {}, run: `git status --porcelain > ~/status; ${solve}` }], second: [look] }, undefined, { before });
  s.build('app');
  // Main names the same file differently, so git makes a side that is in no commit, and after both edits in no file.
  main(s, 'echo theirs > new.txt', 'git mv list.txt b.txt', 'sed -i s/9/nine/ b.txt');
  s.mail(['send', '--as', 'github', '--to', 'app', '--type', 'task', '--re', id, '--subject', 'Bring it up to date'], 'Please.');
  s.give();
  s.build('app');
  assert.match(s.calls('app')[1].prompt, /Merging main left conflicts/);
  const status = readFileSync(s.at('app', 'status'), 'utf8');
  assert.match(status, /^AA new\.txt$/m);
  s.give();
  assert.equal(s.team().build.agent, 'second');
  s.build('second');
  assert.match(s.calls('second')[0].prompt, /still have merge conflicts, solve them first: .*new\.txt/);
  assert.equal(readFileSync(s.at('second', 'status'), 'utf8'), status);
  assert.match(readFileSync(s.at('second', 'sides'), 'utf8'), /^(\S+ blob \d+\n)+$/);
  // It solved nothing, and that isn't lost at the next limit.
  s.know('app', { limit: 0 });
  s.give();
  assert.equal(s.team().build.agent, 'app');
  s.build('app');
  assert.match(s.calls('app')[2].prompt, /still have merge conflicts, solve them first: .*new\.txt/);
  assert.equal(readFileSync(s.at('app', 'status'), 'utf8'), status);
  assert.equal(s.git('app/build', 'show', `task/${id}:new.txt`), 'both');
  assert.match(s.git('app/build', 'log', '-1', '--format=%P', `task/${id}`), new RegExp(s.git('seed', 'rev-parse', 'main')));
});

const secret = `gh${'p'}_${'a1'.repeat(15)}\n`;
const other = '20260101T000000000Z-0123abcd';
const conflict = 'git checkout -q -b x && echo x > c && git add c && git commit -qm x && git checkout -q - && echo y > c && git add c && git commit -qm y; git merge -q x || true';
// A later commit takes the secret out again, but whoever gets the branch gets the earlier one too.
const secretDraft = (s) => {
  s.git('app/build', 'checkout', '-q', '-b', `task/${other}`);
  writeFileSync(s.at('app', 'build', 'key.txt'), secret);
  s.git('app/build', 'add', 'key.txt');
  s.git('app/build', 'commit', '-qm', 'one');
  s.git('app/build', 'rm', '-q', 'key.txt');
  s.git('app/build', 'commit', '-qm', 'two');
  s.git('app/build', 'checkout', '-q', 'main');
};
const isSecret = /can't be given to another agent: the change contains something that looks like a secret/;
const STAY = {
  'a limit that ends soon': [[{ ...half, limit: 300 }], /^(?!.*usage limit)/s],
  'work with a secret': [[{ ...half, write: { 'part.txt': secret }, run: conflict }], isSecret],
  'a secret on the branch to continue from': [[half], isSecret, { before: secretDraft, body: `Continue-from: task/${other}` }],
  'a secret in the reason of the last refusal': [[{ fail: `Broken:\n${secret}` }, half], isSecret],
  'work above 50 MB': [[{ ...half, run: 'head -c 53000000 /dev/urandom > big.bin' }], /can't be given to another agent: the work is too large/],
};
for (const [name, [app, log, more]] of Object.entries(STAY)) {
  test(`the task stays with its agent: ${name}`, async (t) => {
    const { s, id } = hitLimit(t, { app }, undefined, more);
    // It waits, so the program doesn't end by itself.
    const child = spawn(process.execPath, [join(scripts, 'loop-run.mjs'), '--config', s.at('app.run.json'), '--once'], { env: { PATH: process.env.PATH, HOME: s.at('app') } });
    s.services.push(child);
    let text = '';
    child.stderr.on('data', (data) => (text += data));
    for (const end = Date.now() + 60_000; s.mail(['status']).agents.app.beat?.state !== 'waiting' || !log.test(text); ) {
      assert.ok(Date.now() < end && child.exitCode === null, text);
      await new Promise((over) => setTimeout(over, 100));
    }
    assert.equal(s.messages('task')[0].receipt.state, 'claimed');
    assert.ok(existsSync(s.at('app', 'work', id, 'part.txt')));
    assert.deepEqual(readdirSync(s.at('app', 'outbox')), ['agent.card'], 'nothing for others to read');
    if (app[0].run === conflict) assert.notEqual(s.git(`app/work/${id}`, 'ls-files', '--unmerged'), '', 'the conflict is still open here');
  });
}

test('a question that meets a usage limit is answered by another agent', async (t) => {
  const s = setup(t, { app: [{ limit: HOUR }], second: [{ answer: { state: 'done', title: 'It is blue', publicText: 'Blue.', workNotes: '', forPerson: '' } }] });
  s.know('app', { week: 90 });
  s.know('second', { week: 10 });
  const { id } = s.mail(['send', '--as', 'lead', '--to', 'app', '--type', 'question', '--subject', 'Which colour?'], 'Please say.');
  s.give();
  s.build('app');
  assert.equal(s.messages('question')[0].receipt.state, 'released');
  s.give();
  assert.equal(s.team().build.agent, 'second');
  s.build('second');
  const { receipt } = s.messages('question')[0];
  assert.deepEqual([receipt.state, receipt.agent, receipt.prior], ['done', 'second', ['app']]);
  const [answer] = s.messages('answer');
  assert.deepEqual([answer.from, answer.to, answer.subject, answer.thread], ['second', 'lead', 'It is blue', id]);
});

test('only a shared message that the agent has claimed can be given back', (t) => {
  const s = setup(t);
  const id = s.task();
  const release = (message, agent) => s.mailRaw(['release', message, '--as', agent]);
  assert.match(release(id, 'app').stderr, /is not claimed by app/);
  s.mail(['claim', id, '--as', 'second']);
  assert.equal(release(id, 'app').status, 3);
  const note = s.mail(['send', '--as', 'lead', '--to', 'app', '--type', 'note', '--subject', 'Hello'], 'Read this.').id;
  s.mail(['claim', note, '--as', 'app']);
  assert.match(release(note, 'app').stderr, /nobody shares the work/);
  assert.equal(s.messages('task')[0].receipt.state, 'claimed');
  assert.equal(s.messages('note')[0].receipt.state, 'claimed');
});

test('when all are at their limit the task waits for the first one that is back, also for the one that had it', async (t) => {
  const { s, id } = hitLimit(t, { app: [half, build()] });
  s.know('second', { limit: 2 * HOUR });
  s.build('app');
  s.give();
  assert.equal(s.team().build, null);
  assert.match(s.beat().note, /for app \(at its limit until/);
  assert.deepEqual(s.beat().team.work, [{ id, kind: 'build', agent: null, prior: ['app'] }]);
  s.know('app', { limit: 0 });
  s.give();
  assert.equal(s.team().build.takeovers, 0, 'nobody took it over');
  s.build('app');
  assert.ok(s.calls('app')[1].files.includes('part.txt'));
  assert.equal(s.messages('task')[0].receipt.state, 'done');
  assert.ok(existsSync(s.at('app', 'outbox', `${id}.json`)));
});

test('a late result of an agent that no longer has the task is refused and noted', async (t) => {
  const { s, id } = hitLimit(t, { second: [build()] });
  s.build('app');
  s.give();
  assert.match(s.mailRaw(['finish', id, '--as', 'app', '--state', 'done']).stderr, /already released/);
  s.mail(['claim', id, '--as', 'second']);
  writeFileSync(s.at('mail', 'STOP'), '');
  assert.match(s.mailRaw(['release', id, '--as', 'second']).stderr, /STOP is set/);
  rmSync(s.at('mail', 'STOP'));
  assert.match(s.mailRaw(['claim', id, '--as', 'app', '--resume']).stderr, /belongs to second/);
  s.write(`app/outbox/${id}.json`, { id, thread: id, title: 'Late', publicText: 'Late.' });
  assert.match(s.giveReview(), /refused what app handed over/);
  assert.deepEqual(s.team().reviews, {});
});

test('a restart between saved and taken over loses nothing and counts no attempt', async (t) => {
  const { s, id } = hitLimit(t, { app: [half, half], second: [build()] });
  for (const agent of ['app', 'second']) s.write(`${agent}.run.json`, { ...s.read(`${agent}.run.json`), maxAttempts: 1 });
  // Cut off before the task was given back: the work is saved, and the task still belongs to the first one.
  s.build('app');
  const released = s.read(`mail/receipts/app/${id}.json`);
  s.write(`mail/receipts/app/${id}.json`, { state: 'claimed', attempts: 1, at: released.at });
  s.write(`app/work/${id}.state.json`, { costUsd: 1, lastFailure: '', paused: true });
  s.publish();
  assert.deepEqual(s.beat().team.work, [{ id, kind: 'build', agent: 'app' }]);
  s.build('app');
  assert.equal(s.calls('app').length, 2);
  s.give();
  // Cut off again after the work was laid out, before the claim.
  mkdirSync(s.at('second', 'work', id), { recursive: true });
  writeFileSync(s.at('second', 'work', id, 'old.txt'), 'old\n');
  s.publish();
  assert.equal(s.team().build.agent, 'second');
  s.build('second');
  assert.deepEqual(s.calls('second')[0].files.filter((name) => name.endsWith('.txt')), ['part.txt']);
  assert.equal(s.messages('task')[0].receipt.state, 'done');
});

test('a build is parked instead of being taken over a fourth time', async (t) => {
  const cheap = { ...half, cost: 1 };
  const { s, id } = hitLimit(t, { app: [cheap, cheap], second: [cheap, cheap] });
  s.build('app');
  for (const agent of ['second', 'app', 'second']) {
    s.know(agent, { limit: 0 });
    s.give();
    assert.equal(s.team().build.agent, agent);
    s.build(agent);
  }
  assert.equal(s.messages('task')[0].receipt.state, 'parked');
  const [result] = s.messages('result');
  assert.equal(result.outcome, 'parked');
  assert.match(result.subject, /^Parked after 3 takeovers/);
  assert.match(result.body, /second, which has it now, is at its limit too, until .*part\.txt/s);
  s.publish();
  assert.deepEqual(s.team().takeovers, {});
  assert.equal(s.git('second/build', 'show', `task/${id}:part.txt`), 'half');
});

test('nobody takes a build over when nobody would be left to review it, and broken work parks the task', async (t) => {
  const { s, id } = hitLimit(t, {}, { reviewers: ['app', 'second'] });
  s.build('app');
  s.give();
  assert.equal(s.team().build, null);
  s.write('publish.json', { ...s.fixed, ...s.lists, reviewers: [...s.lists.reviewers, { agent: 'third', verdicts: 'third/verdicts' }] });
  s.publish();
  s.give();
  assert.equal(s.team().build.agent, 'second');
  // A link could lead to a file that only this agent may read. It isn't followed, and the task isn't begun.
  const saved = s.at('app', 'outbox', `${id}.saved`);
  renameSync(saved, `${saved}.real`);
  symlinkSync(`${saved}.real`, saved);
  s.write('second.run.json', { ...s.read('second.run.json'), retrySeconds: 0.1 });
  assert.match(s.build('second'), /the saved work of another agent can't be taken over/);
  assert.equal(s.messages('task')[0].receipt.state, 'released');
  renameSync(`${saved}.real`, saved);
  writeFileSync(`${saved}.bundle`, 'broken');
  s.build('second');
  assert.equal(s.calls('second').length, 0);
  assert.match(s.messages('result')[0].body, /is missing or broken.*goes to the agent that has this branch/s);
  assert.equal(s.messages('result')[0].took, undefined, 'what the first one spent is not known here');
  assert.equal(s.mail(['stats', '--json']).agents.second.notKnown, 1);
  // The commits from before are with the first one, so what follows goes there.
  s.mail(['send', '--as', 'lead', '--to', 'app', '--type', 'task', '--re', id, '--subject', 'Once more'], 'Please.');
  s.know('app', { limit: 0 });
  s.give();
  assert.equal(s.team().build.agent, 'app');
});

test('a review that meets a usage limit goes to another reviewer, never to one that wrote, and a late one is refused', async (t) => {
  const s = setup(t, { app: [build()], rev: [{ limit: HOUR }], third: [refuse()] }, { reviewers: ['rev', 'second', 'third', 'app'] });
  for (const agent of ['app', 'second', 'third']) s.know(agent, { week: 50 });
  s.know('rev', { week: 90 });
  s.know('second', { limit: HOUR });
  const id = s.task();
  s.give();
  s.build('app');
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'rev');
  s.know('third', { limit: HOUR });
  s.review('third');
  s.review('rev');
  s.publish();
  assert.equal(s.team().reviews[id].agent, 'rev', 'all are at their limit');
  s.know('third', { limit: 0 });
  s.review('third');
  assert.match(s.publish(), /third takes the review over from rev/);
  assert.deepEqual(s.beat().team.work, [{ id, kind: 'review', agent: 'third', prior: ['rev'] }]);
  const { digest } = s.team().reviews[id];
  s.write(`rev/verdicts/${id}.json`, { digest, approve: true, text: 'Late.' });
  assert.match(s.publish(), /refused the late review of rev, because third has it now/);
  s.review('rev');
  assert.equal(s.calls('rev').length, 1);
  s.review('third');
  s.publish();
  assert.match(s.messages('task').at(-1).body, /Loses data/);
});

test('a reviewer drops its answer when somebody else has the review by then', async (t) => {
  const s = setup(t, { app: [build()] });
  const id = s.task();
  s.give();
  s.build('app');
  s.giveReview();
  const { agent } = s.team().reviews[id];
  s.write(`${agent}/plan.json`, [refuse({ run: `echo '{"reviewers":{},"reviews":{}}' > ${s.at('visibility', 'v.team.json')}` })]);
  assert.match(s.review(agent), /came too late and is dropped/);
  assert.ok(!existsSync(s.at(agent, 'verdicts', `${id}.json`)));
});

test('a review is parked instead of being taken over a fourth time', async (t) => {
  const s = setup(t, { app: [build()] }, { reviewers: ['rev', 'second'] });
  const id = s.task();
  s.know('second', { limit: HOUR });
  s.give();
  s.build('app');
  s.giveReview();
  for (const agent of ['rev', 'second', 'rev', 'second']) {
    assert.equal(s.team().reviews[id].agent, agent);
    const other = agent === 'rev' ? 'second' : 'rev';
    s.know(agent, { limit: HOUR });
    s.know(other, { limit: 0 });
    s.write(`${agent}/plan.json`, [{ limit: HOUR }]);
    for (const name of [other, agent]) s.review(name);
    s.publish();
  }
  s.publish();
  const parked = s.messages('result').filter((msg) => /^Review parked/.test(msg.subject));
  assert.equal(parked.length, 1);
  assert.equal(parked[0].outcome, 'needs-person');
  assert.match(parked[0].body, /took the review over 3 times/);
});

test('a review that waits behind a busy reviewer goes to one that is free', async (t) => {
  const s = setup(t, { app: [build()] }, { reviewers: ['rev', 'second', 'app'] });
  s.know('rev', { week: 90 });
  s.know('second', { week: 10 });
  const id = s.task();
  s.give();
  s.build('app');
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'rev');
  s.elsewhere('rev', { running: true });
  s.review('rev');
  assert.equal(s.calls('rev').length, 1, 'it starts when asked, so hold the verdict back');
  rmSync(s.at('rev', 'verdicts', `${id}.json`), { force: true });
  s.review('second');
  assert.match(s.publish(), /second takes the review over from rev, which is busy/);
  assert.equal(s.team().reviews[id].agent, 'second');
});

test('a fallback agent gets work only when no other one is free', () => {
  const card = (agent, more = {}) => ({ agent, away: false, limitedUntil: '', busy: false, weekLeft: 50, ...more });
  assert.equal(choose([card('local', { fallback: true, weekLeft: 90 }), card('cloud')]).agent, 'cloud');
  assert.equal(choose([card('local', { fallback: true }), card('cloud', { busy: true })]).agent, 'local');
  assert.equal(choose([card('local', { fallback: true }), card('cloud', { limitedUntil: 'x' })]).agent, 'local');
});

// A change that "rev" has to review, and "second" is the only other one that may.
async function waitingReview(t) {
  const s = setup(t, { app: [build()] }, { reviewers: ['rev', 'second', 'app'] });
  s.know('rev', { week: 90 });
  s.know('second', { week: 10 });
  const id = s.task();
  s.give();
  s.build('app');
  s.giveReview();
  assert.equal(s.team().reviews[id].agent, 'rev');
  // What "rev" shows about itself from now on.
  const shows = (change) => s.write('rev/verdicts/agent.card', { ...s.card('rev', 'verdicts'), at: new Date().toISOString(), ...change });
  return { s, id, shows };
}

test('a review moves away from a reviewer that is silent or waits for money', async (t) => {
  const old = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  for (const gone of [{ at: old(6) }, { waits: 'The limit for 24 hours is used up.' }]) {
    const { s, id, shows } = await waitingReview(t);
    shows({ at: old(3) });
    s.publish();
    assert.equal(s.team().reviews[id].agent, 'rev', 'silent for a short time only');
    shows(gone);
    assert.match(s.publish(), /second takes the review over from rev, which is away/);
    assert.equal(s.team().reviews[id].agent, 'second');
  }
});

test('a review that is already running stays with its reviewer while another one is free', async (t) => {
  const { s, id, shows } = await waitingReview(t);
  shows({ busy: true, reviewing: id });
  s.publish();
  assert.equal(s.team().reviews[id].agent, 'rev');
  shows({ busy: true, reviewing: other });
  s.publish();
  assert.equal(s.team().reviews[id].agent, 'second', 'the same reviewer, busy with something else');
});

test('a review that ends with an error is not shown as running any more', async (t) => {
  const { s, id } = await waitingReview(t);
  // A file in place of a folder, so that the start itself fails.
  s.write('rev.review.json', { ...s.read('rev.review.json'), claude: s.at('token', 'claude') });
  assert.match(s.review('rev'), new RegExp(`${id}\\.json: spawn ENOTDIR`));
  assert.equal(s.card('rev', 'verdicts').reviewing, null);
});

// "app" is the fallback, and "second" has shown itself before there was a task.
function fallbackBuilder(t, plans) {
  const s = setup(t, plans);
  s.write('publish.json', { ...s.fixed, ...s.lists, builders: [{ ...s.lists.builders[0], fallback: true }, s.lists.builders[1]] });
  s.know('app', { week: 90 });
  s.know('second', { week: 10 });
  return s;
}

test('a fallback builder that asks first does not get the task while another one is free', async (t) => {
  const s = fallbackBuilder(t);
  s.build('second');
  const id = s.task();
  s.build('app');
  s.publish();
  assert.equal(s.card('app').wants, id);
  assert.equal(s.card('second').wants, undefined);
  assert.equal(s.team().build, null, 'the other one has not asked yet');
  s.build('second');
  s.publish();
  assert.deepEqual(s.team().build, { id, agent: 'second' });
});

test('a fallback builder gets the task when the other one is busy, at its limit, away or can not build it', async (t) => {
  const cases = {
    busy: (s) => s.elsewhere('second', { running: true }),
    limit: (s) => s.know('second', { limit: HOUR }),
    away: (s) => s.write('second/outbox/agent.card', { ...s.card('second'), at: new Date(Date.now() - 6 * 60_000).toISOString() }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = fallbackBuilder(t);
    s.build('second');
    change(s);
    if (name !== 'away') s.build('second');
    const id = s.task();
    s.build('app');
    s.publish();
    assert.deepEqual(s.team().build, { id, agent: 'app' }, name);
  }
  // The branch is with the fallback, so nobody else is waited for.
  const s = fallbackBuilder(t, { app: [build()] });
  const first = s.task();
  s.build('app');
  s.publish();
  s.build('app');
  s.build('second');
  const { id } = s.mail(['send', '--as', 'lead', '--to', 'app', '--type', 'task', '--re', first, '--subject', 'Go on'], 'Please.');
  s.build('app');
  s.publish();
  assert.deepEqual(s.team().build, { id, agent: 'app' });
});

for (const [name, setting, why] of [['money', { maxDayUsd: 1 }, /used up/], ['disk space', { minFreeGb: 1e9 }, /GB free for/]]) test(`a builder that waits for ${name} does not keep the task from a fallback`, async (t) => {
  const s = fallbackBuilder(t);
  s.write('second.run.json', { ...s.read('second.run.json'), ...setting });
  if (setting.maxDayUsd) s.write('second/work/day-costs.run.json', { costs: [{ at: Date.now(), usd: 5 }] });
  const id = s.task();
  // It waits, so the program doesn't end by itself.
  s.services.push(spawn(process.execPath, [join(scripts, 'loop-run.mjs'), '--config', s.at('second.run.json')], { env: { PATH: process.env.PATH, HOME: s.at('second') }, stdio: 'ignore' }));
  for (const end = Date.now() + 60_000; s.mail(['status']).agents.second.beat?.state !== 'waiting'; ) {
    assert.ok(Date.now() < end);
    await new Promise((over) => setTimeout(over, 100));
  }
  assert.match(s.card('second').waits, why);
  s.build('app');
  s.publish();
  assert.deepEqual(s.team().build, { id, agent: 'app' });
});

test('a fallback reviewer gets the review only when the other one is not free', async (t) => {
  for (const isFree of [true, false]) {
    const s = setup(t, { app: [build()] });
    s.write('publish.json', { ...s.fixed, ...s.lists, reviewers: [{ ...s.lists.reviewers[0], fallback: true }, s.lists.reviewers[1]] });
    s.know('rev', { week: 90 });
    s.know('second', { week: 10 });
    const id = s.task();
    s.build('app');
    s.publish();
    s.build('app');
    if (!isFree) s.know('second', { limit: HOUR });
    s.giveReview();
    assert.equal(s.team().reviews[id].agent, isFree ? 'second' : 'rev');
  }
});
