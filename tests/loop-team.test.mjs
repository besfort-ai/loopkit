// Several agents for one repository: who gets a task, who gets a review, and who never does.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { choose, writersOf } from '../scripts/lib/team.mjs';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const HOUR = 3600;

// A stand-in for Claude. Each agent has a home and a plan of its own. "limit" is in how many seconds its limit ends.
const FAKE = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const at = (name) => process.env.HOME + '/' + name;
const plan = JSON.parse(readFileSync(at('plan.json'), 'utf8'));
const step = plan.shift() ?? {};
writeFileSync(at('plan.json'), JSON.stringify(plan));
appendFileSync(at('calls.jsonl'), JSON.stringify({ prompt: readFileSync(0, 'utf8'), args: process.argv }) + '\\n');
for (const [file, text] of Object.entries(step.write ?? {})) writeFileSync(file, text);
const say = (event) => console.log(JSON.stringify(event));
if (step.week !== undefined) say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 1 - step.week / 100 } });
if (step.limit) say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Date.now() / 1000 + step.limit } });
if (step.limit || step.outage) say({ type: 'result', is_error: true, terminal_reason: 'api_error', total_cost_usd: 0, result: 'try again later' });
else say({ type: 'result', is_error: false, subtype: 'success', total_cost_usd: 1, structured_output: step.answer });
`;

const build = (text = 'hi\n', more = {}) => ({ write: { 'new.txt': text }, answer: { state: 'done', title: 'Add the file', publicText: 'Added it.', workNotes: '', forPerson: '' }, ...more });
const refuse = (more = {}) => ({ answer: { approve: false, summary: 'Broken.', findings: [{ file: 'new.txt', problem: 'Loses data', blocking: true }] }, ...more });

// Every program runs one round at a time, so each step of a test says who does what.
function setup(t, plans = {}, { builders = ['app', 'second'], reviewers = ['rev', 'second'], teams = { app: builders } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-team-'));
  const services = [];
  t.after(async () => {
    for (const child of services) {
      const gone = new Promise((over) => child.once('close', over));
      if (child.kill('SIGKILL')) await gone;
    }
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
  const s = setup(t, { app: [build('hi\n', { week: 40 })], rev: [{ outage: true }, { limit: HOUR }, refuse()] });
  const id = s.task();
  s.give();
  s.build('app');
  s.build('app');
  assert.equal(Math.round(s.card('app').weekLeft), 40);
  s.giveReview();
  s.review('rev');
  s.review('rev');
  assert.equal(s.card('rev', 'verdicts').limitedUntil, '', 'the outage before');
  s.publish();
  assert.equal(s.team().reviews[id].agent, 'rev', 'a review that has begun stays where it is');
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
});
