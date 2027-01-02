import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'loop-inbox.mjs');
const TOKEN = '123456:bot-secret-value';
const CHAT = -100;
const USER = 42;
const NEEDS = 'needs-decision';

async function serve(t, handle) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const [status, data] = handle(req, raw ? JSON.parse(raw) : {});
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

// Just enough of GitHub: issues, their labels, comments and events, who may write, repository labels.
// As there, a list finds a label in any case of letters.
// "refuse" gets each request and may return an answer of its own.
async function fakeGitHub(t) {
  const hub = { issues: new Map(), labels: [], down: false, writers: ['owner'], refuse: () => null };
  hub.add = (number, { labels = [], body = '', title = `Item ${number}`, state = 'open', ...more } = {}) => {
    const issue = { number, title, body, state, labels: labels.map((name) => ({ name })), html_url: `https://github.com/o/r/issues/${number}`, comments: [], events: [], user: { login: 'owner', type: 'User' }, lastEditedAt: null, ...more };
    hub.issues.set(number, issue);
    return issue;
  };
  hub.names = (number) => hub.issues.get(number).labels.map((l) => l.name).sort();
  hub.url = await serve(t, (req, body) => {
    if (req.headers.authorization !== 'Bearer tok') return [401, {}];
    const { pathname, searchParams: query } = new URL(req.url, 'http://x');
    const refused = hub.refuse(`${req.method} ${pathname.replace('/repos/o/r', '')}`, body);
    if (refused) return refused;
    if (pathname === '/graphql') {
      const { lastEditedAt } = hub.issues.get(body.variables.number);
      return [200, { data: { repository: { issueOrPullRequest: { lastEditedAt } } } }];
    }
    const path = pathname.replace('/repos/o/r', '');
    if (path === '/labels' && req.method === 'POST') {
      if (hub.labels.includes(body.name)) return [422, {}];
      hub.labels.push(body.name);
      return [201, body];
    }
    if (path === '/issues') {
      const all = [...hub.issues.values()].filter((i) => i.state === 'open' && i.labels.some((l) => l.name.toLowerCase() === query.get('labels').toLowerCase()));
      return [200, query.get('page') === '1' ? all : []];
    }
    const login = path.match(/^\/collaborators\/([^/]+)\/permission$/)?.[1];
    if (login) return [200, { permission: hub.writers.includes(login) ? 'write' : 'read' }];
    const match = path.match(/^\/issues\/(\d+)(\/.*)?$/);
    const issue = match && hub.issues.get(Number(match[1]));
    if (!issue) return [404, {}];
    const rest = match[2] ?? '';
    if (req.method !== 'GET' && hub.down) return [502, {}];
    if (!rest && req.method === 'PATCH') Object.assign(issue, body);
    if (!rest) return [200, issue];
    if (rest === '/comments' && req.method === 'POST') {
      issue.comments.push({ body: body.body });
      return [201, {}];
    }
    if (rest === '/events') return [200, query.get('page') === '1' ? issue.events : []];
    if (rest === '/comments') return [200, query.get('page') === '1' ? issue.comments : []];
    if (rest === '/labels') {
      for (const name of body.labels) if (!issue.labels.some((l) => l.name === name)) issue.labels.push({ name });
      return [200, issue.labels];
    }
    const name = decodeURIComponent(rest.replace('/labels/', ''));
    if (!issue.labels.some((l) => l.name === name)) return [404, {}];
    issue.labels = issue.labels.filter((l) => l.name !== name);
    return [200, issue.labels];
  });
  return hub;
}

async function fakeTelegram(t) {
  const chat = { sent: [], edits: [], answers: [], updates: [], next: 100, update: 1, fail: false, refuse: () => null };
  chat.url = await serve(t, (req, body) => {
    const method = req.url.replace(`/bot${TOKEN}/`, '');
    if (chat.fail) return [500, { ok: false, description: `broken for ${req.url}` }];
    const refused = chat.refuse(method, body);
    if (refused) return [refused, { ok: false, error_code: refused, description: 'refused' }];
    let result = true;
    if (method === 'getUpdates') result = chat.updates.filter((u) => u.update_id >= (body.offset ?? 0));
    if (method === 'sendMessage') {
      chat.sent.push({ ...body, message_id: ++chat.next });
      result = { message_id: chat.next };
    }
    if (method === 'editMessageText' && chat.deleted) return [400, { ok: false, description: 'message to edit not found' }];
    if (method === 'editMessageText') chat.edits.push(body);
    if (method === 'answerCallbackQuery') chat.answers.push(body.text);
    return [200, { ok: true, result }];
  });
  // A press on a button of a card, by default the newest one.
  chat.press = (word, { card = chat.sent.at(-1), user = USER, chatId = CHAT } = {}) => {
    const button = (card.reply_markup ?? chat.edits.at(-1).reply_markup).inline_keyboard[0].find((b) => b.text === word);
    chat.updates.push({ update_id: chat.update++, callback_query: { id: 'c', from: { id: user }, data: button.callback_data, message: { message_id: card.message_id, chat: { id: chatId } } } });
  };
  chat.reply = (to, text, { user = USER } = {}) =>
    chat.updates.push({ update_id: chat.update++, message: { message_id: ++chat.next, from: { id: user }, chat: { id: CHAT }, text, reply_to_message: { message_id: to, from: { id: 1, is_bot: true } } } });
  return chat;
}

async function setup(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await fakeGitHub(t);
  const chat = await fakeTelegram(t);
  writeFileSync(join(dir, 'token'), 'tok\n');
  writeFileSync(join(dir, 'bot'), `${TOKEN}\n`);
  writeFileSync(join(dir, 'inbox.json'), JSON.stringify({
    slug: 'o/r', api: hub.url, telegramApi: chat.url, tokenFile: 'token', telegramTokenFile: 'bot',
    chatId: CHAT, userIds: [USER], state: 'state', ...extra,
  }));
  const run = (...args) =>
    new Promise((done) => {
      execFile(process.execPath, [script, ...args, '--config', join(dir, 'inbox.json'), '--once'], (err, stdout, stderr) => done({ code: err ? err.code : 0, out: stdout + stderr }));
    });
  const ok = async (...args) => {
    const result = await run(...args);
    assert.equal(result.code, 0, result.out);
    return result.out;
  };
  return { dir, hub, chat, run, ok };
}

const BODY = 'Ask: Ship the new price page?\nBlast radius: only the price page changes.\nLink: https://github.com/o/r/pull/9/files\n';

test('an item that needs a decision gets one card with three buttons', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  await ok();
  assert.equal(chat.sent.length, 1);
  const [card] = chat.sent;
  assert.equal(card.chat_id, CHAT);
  assert.equal(card.parse_mode, undefined);
  assert.match(card.text, /Ship the new price page\?/);
  assert.match(card.text, /only the price page changes\./);
  assert.match(card.text, /https:\/\/github\.com\/o\/r\/pull\/9\/files/);
  assert.match(card.text, /issues\/1/);
  assert.deepEqual(card.reply_markup.inline_keyboard[0].map((b) => b.text), ['Approve', 'Reject', 'Comment']);
});

test('a card never holds a secret', async (t) => {
  const { hub, chat, ok } = await setup(t);
  const secret = `ghp_${'a'.repeat(30)}`;
  hub.add(1, { labels: [NEEDS], body: `Ask: use ${secret}?` });
  await ok();
  assert.ok(!chat.sent[0].text.includes(secret));
});

test('Approve is written to the issue once and makes it ready', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.press('Approve');
  await ok();
  chat.press('Approve');
  chat.press('Reject');
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
  assert.equal(hub.issues.get(1).state, 'open');
  assert.equal(hub.issues.get(1).comments.length, 1);
  assert.match(hub.issues.get(1).comments[0].body, /Approved.*Telegram user 42/s);
  assert.equal(chat.sent.length, 1);
  assert.match(chat.edits.at(-1).text, /Approved/);
});

test('Reject is written to the issue and closes it', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.press('Reject');
  await ok();
  assert.deepEqual(hub.names(1), []);
  assert.equal(hub.issues.get(1).state, 'closed');
  assert.equal(hub.issues.get(1).state_reason, 'not_planned');
  assert.match(hub.issues.get(1).comments[0].body, /Rejected/);
});

test('another user or another chat decides nothing', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.press('Approve', { user: 7 });
  chat.press('Approve', { chatId: 7 });
  chat.reply(chat.sent[0].message_id, 'let me in', { user: 7 });
  await ok();
  assert.deepEqual(hub.names(1), [NEEDS]);
  assert.equal(hub.issues.get(1).comments.length, 0);
});

test('a card of an older text approves nothing and is replaced in place', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  hub.issues.get(1).body = 'Ask: Delete everything?';
  chat.press('Approve');
  await ok();
  assert.deepEqual(hub.names(1), [NEEDS]);
  await ok();
  assert.equal(chat.sent.length, 1);
  assert.match(chat.edits.at(-1).text, /Delete everything\?/);
  chat.press('Approve', { card: { message_id: chat.sent[0].message_id } });
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
});

test('a decision that GitHub did not take is finished later', async (t) => {
  const { hub, chat, run, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.press('Approve');
  hub.down = true;
  await run();
  assert.deepEqual(hub.names(1), [NEEDS]);
  hub.down = false;
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
  assert.equal(hub.issues.get(1).comments.length, 1);
});

test('Comment asks for a reply and posts it without changing labels', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.press('Comment');
  await ok();
  const prompt = chat.sent.at(-1);
  assert.equal(prompt.reply_markup.force_reply, true);
  chat.reply(prompt.message_id, 'Which currency?');
  await ok();
  assert.deepEqual(hub.names(1), [NEEDS]);
  assert.match(hub.issues.get(1).comments[0].body, /> Which currency\?/);
});

test('a label that is taken away takes the buttons away, and a new one brings a new card', async (t) => {
  const { hub, chat, ok } = await setup(t);
  const issue = hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  issue.labels = [];
  await ok();
  assert.deepEqual(chat.edits.at(-1).reply_markup, { inline_keyboard: [] });
  issue.labels = [{ name: NEEDS }];
  await ok();
  assert.equal(chat.sent.length, 2);
});

test('the label names can be set', async (t) => {
  const { hub, chat, ok } = await setup(t, { labels: { decision: 'needs-owner' } });
  hub.add(1, { labels: ['needs-owner'] });
  await ok();
  assert.equal(chat.sent.length, 1);
});

test('a waiting item becomes ready once everything it waits on is closed', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(2, { state: 'closed' });
  const other = hub.add(3);
  hub.add(1, { labels: ['waiting-on-pr'], body: 'Waiting on: #2, https://github.com/o/r/pull/3\n' });
  hub.add(4, { labels: ['waiting-on-pr'], body: 'No line. See #2.\n> Waiting on: #2\n' });
  await ok();
  assert.deepEqual(hub.names(1), ['waiting-on-pr']);
  other.state = 'closed';
  await ok();
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
  assert.equal(hub.issues.get(1).comments.length, 1);
  assert.deepEqual(hub.names(4), ['waiting-on-pr']);
});

test('a card that was deleted in the chat is sent again when the text changes', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.deleted = true;
  hub.issues.get(1).body = 'Ask: Something else?';
  await ok();
  assert.equal(chat.sent.length, 2);
  assert.match(chat.sent[1].text, /Something else\?/);
});

test('a reference with dots for a repository name is not followed', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(1, { labels: ['waiting-on-pr'], body: 'Waiting on: ../..#1' });
  const out = await ok();
  assert.deepEqual(hub.names(1), ['waiting-on-pr']);
  assert.equal(out, '');
});

test('an upstream item that cannot be read keeps the item waiting', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(1, { labels: ['waiting-on-pr'], body: 'Waiting on: #99' });
  await ok();
  assert.deepEqual(hub.names(1), ['waiting-on-pr']);
});

test('the bot token is not in the output or in the state', async (t) => {
  const { dir, hub, chat, run } = await setup(t);
  hub.add(1, { labels: [NEEDS] });
  chat.fail = true;
  const { out } = await run();
  assert.match(out, /Telegram/);
  assert.ok(!out.includes('bot-secret-value'), out);
  chat.fail = false;
  await run();
  assert.ok(!readFileSync(join(dir, 'state', '1.json'), 'utf8').includes('bot-secret-value'));
});

test('labels creates the labels and may run again', async (t) => {
  const { hub, ok } = await setup(t);
  await ok('labels');
  await ok('labels');
  assert.deepEqual(hub.labels.sort(), ['deferred', NEEDS, 'ready', 'waiting-on-pr']);
});

test('migrate shows how it would sort blocked items and changes them only with --apply', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(1, { labels: ['blocked'], body: 'Waiting on: #9' });
  hub.add(2, { labels: ['blocked'], body: 'Ask: Which one?' });
  hub.add(3, { labels: ['blocked'], body: 'Later.' });
  hub.add(4, { labels: ['blocked'] });
  const plan = await ok('migrate', '--set', '3=deferred');
  assert.match(plan, /#1.*waiting-on-pr/);
  assert.match(plan, /#4.*left/);
  assert.deepEqual(hub.names(1), ['blocked']);
  await ok('migrate', '--set', '3=deferred', '--apply');
  assert.deepEqual([1, 2, 3, 4].map((n) => hub.names(n)[0]), ['waiting-on-pr', NEEDS, 'deferred', 'blocked']);
});

const WAITS = 'waiting-on-pr';

test('a card that Telegram refuses does not stop the next one', async (t) => {
  const { hub, chat, run } = await setup(t);
  hub.add(1, { labels: [NEEDS], title: 'Bad' });
  hub.add(2, { labels: [NEEDS], title: 'Good' });
  chat.refuse = (method, body) => method === 'sendMessage' && /Bad/.test(body.text) && 400;
  const { code, out } = await run();
  assert.equal(code, 1);
  assert.match(out, /#1: Telegram sendMessage/);
  assert.deepEqual(chat.sent.map((card) => card.text.match(/Good/)?.[0]), ['Good']);
});

test('a decision that GitHub keeps refusing does not stop other cards and is not asked again', async (t) => {
  const { hub, chat, run, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.press('Reject');
  hub.refuse = (request) => request === 'PATCH /issues/1' && [403, { message: 'Resource not accessible' }];
  await run();
  assert.match(chat.edits.at(-1).text, /Rejected, but GitHub has not taken it yet/);
  hub.add(2, { labels: [NEEDS] });
  assert.equal((await run()).code, 1);
  assert.equal(chat.sent.length, 2);
  assert.match(chat.sent[1].text, /#2 /);
  hub.refuse = () => null;
  await ok();
  assert.equal(hub.issues.get(1).state, 'closed');
  assert.equal(hub.issues.get(1).comments.length, 1);
});

test('a waiting item that GitHub refuses to change does not stop the next one', async (t) => {
  const { hub, run } = await setup(t);
  hub.add(9, { state: 'closed' });
  hub.add(1, { labels: [WAITS], body: 'Waiting on: #9' });
  hub.add(2, { labels: [WAITS], body: 'Waiting on: #9' });
  hub.refuse = (request) => request === 'POST /issues/1/labels' && [403, {}];
  assert.equal((await run()).code, 1);
  assert.deepEqual(hub.names(1), [WAITS]);
  assert.deepEqual(hub.names(2), ['ready']);
});

test('a reply that GitHub refuses for good is given up, and the next one is handled', async (t) => {
  const { hub, chat, run, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS] });
  hub.add(2, { labels: [NEEDS] });
  await ok();
  const [one, two] = chat.sent;
  chat.reply(one.message_id, 'first');
  chat.reply(two.message_id, 'second');
  hub.refuse = (request) => request === 'POST /issues/1/comments' && [403, { message: 'Issue is locked' }];
  assert.equal((await run()).code, 1);
  assert.match(hub.issues.get(2).comments[0].body, /second/);
  assert.ok(chat.sent.some((message) => /refused/.test(message.text)));
  hub.refuse = () => null;
  await ok();
  assert.equal(hub.issues.get(1).comments.length, 0);
});

test('a press that Telegram refuses for good is given up, and the next one is handled', async (t) => {
  const { hub, chat, run, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS] });
  hub.add(2, { labels: [NEEDS] });
  await ok();
  const [one, two] = chat.sent;
  chat.press('Comment', { card: one });
  chat.press('Approve', { card: two });
  chat.refuse = (method, body) => method === 'sendMessage' && Boolean(body.reply_markup?.force_reply) && 400;
  assert.equal((await run()).code, 1);
  assert.deepEqual(hub.names(2), ['ready']);
  assert.match(chat.answers[0], /refused/);
});

for (const [name, answer] of [['an outage', [502, {}]], ['a rate limit', [403, { message: 'You have exceeded a secondary rate limit' }]]]) {
  test(`a reply during ${name} is posted later`, async (t) => {
    const { hub, chat, run, ok } = await setup(t);
    hub.add(1, { labels: [NEEDS] });
    await ok();
    chat.reply(chat.sent[0].message_id, 'keep me');
    hub.refuse = (request) => request === 'POST /issues/1/comments' && answer;
    assert.equal((await run()).code, 1);
    hub.refuse = () => null;
    await ok();
    assert.equal(hub.issues.get(1).comments.length, 1);
    assert.match(hub.issues.get(1).comments[0].body, /keep me/);
  });
}

const at = (minute) => `2030-01-01T00:0${minute}:00Z`;
const labelledAt = (minute, login = 'owner') => ({ id: minute, event: 'labeled', label: { name: WAITS }, created_at: at(minute), actor: { login } });
const outsider = { login: 'guest', type: 'User' };

for (const [name, more, becomesReady] of [
  ['was not changed', {}, true],
  ['was changed before the label was set', { lastEditedAt: at(1) }, true],
  ['was changed after the label was set', { lastEditedAt: at(3) }, false],
  ['got a new title after the label was set', { events: [labelledAt(2), { event: 'renamed', created_at: at(3) }] }, false],
  ['was changed and then labelled again', { lastEditedAt: at(3), events: [labelledAt(2), labelledAt(4)] }, true],
  ['got its label from its author', { events: [labelledAt(2, 'guest')] }, false],
  ['has no note of when its label was set', { events: [] }, false],
]) {
  test(`a waiting item of somebody without write access that ${name} ${becomesReady ? 'becomes' : 'does not become'} ready`, async (t) => {
    const { hub, ok } = await setup(t);
    hub.add(9, { state: 'closed' });
    hub.add(1, { labels: [WAITS], body: 'Waiting on: #9', user: outsider, events: [labelledAt(2)], ...more });
    await ok();
    await ok();
    assert.deepEqual(hub.names(1), [becomesReady ? 'ready' : WAITS]);
    assert.equal(hub.issues.get(1).comments.length, 1);
    assert.match(hub.issues.get(1).comments[0].body, becomesReady ? /No longer waiting/ : /set .*again/);
  });
}

test('a waiting item of somebody with write access becomes ready also after a change', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(9, { state: 'closed' });
  hub.add(1, { labels: [WAITS], body: 'Waiting on: #9', events: [labelledAt(2)], lastEditedAt: at(3) });
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
});

test('a waiting item that a bot opened and labelled itself becomes ready', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(9, { state: 'closed' });
  hub.add(1, { labels: [WAITS], body: 'Waiting on: #9', user: { login: 'helper[bot]', type: 'Bot' }, events: [labelledAt(2, 'helper[bot]')] });
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
});

for (const other of [NEEDS, 'deferred']) {
  test(`a waiting item that is also ${other} stops waiting but does not become ready`, async (t) => {
    const { hub, ok } = await setup(t);
    hub.add(9, { state: 'closed' });
    hub.add(1, { labels: [WAITS, other], body: 'Waiting on: #9' });
    await ok();
    assert.deepEqual(hub.names(1), [other]);
  });
}

for (const other of [WAITS, 'deferred']) {
  test(`Approve does not make an item ready that is also ${other}, and the card says so`, async (t) => {
    const { hub, chat, ok } = await setup(t);
    hub.add(1, { labels: [NEEDS, other], body: BODY });
    await ok();
    chat.press('Approve');
    await ok();
    assert.deepEqual(hub.names(1), [other]);
    assert.match(hub.issues.get(1).comments[0].body, /Approved/);
    assert.match(chat.edits.at(-1).text, new RegExp(`Approved\\. Not "ready" yet: it is also "${other}"\\.`));
  });
}

test('a reply that looks like it holds a secret is not posted', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS] });
  await ok();
  chat.reply(chat.sent[0].message_id, `use ghp_${'a'.repeat(30)}`);
  await ok();
  assert.equal(hub.issues.get(1).comments.length, 0);
  assert.match(chat.sent.at(-1).text, /not posted/);
});

for (const [name, extra] of [['chatId', { chatId: String(CHAT) }], ['a userIds entry', { userIds: [USER, '43'] }], ['an empty userIds', { userIds: [] }]]) {
  test(`${name} that is no number is refused`, async (t) => {
    const { hub, chat, run } = await setup(t, extra);
    hub.add(1, { labels: [NEEDS] });
    const { code, out } = await run();
    assert.equal(code, 1);
    assert.match(out, /must be a number/);
    assert.equal(chat.sent.length, 0);
  });
}

test('a long line is not cut inside a character', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: `Ask: ${'😀'.repeat(300)}` });
  await ok();
  assert.ok(chat.sent[0].text.isWellFormed());
  assert.ok(chat.sent[0].text.includes(`${'😀'.repeat(199)}…`));
});

test('a reply to the prompt of a card that is done is answered', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  const [card] = chat.sent;
  chat.press('Comment');
  await ok();
  const prompt = chat.sent.at(-1);
  chat.press('Approve', { card });
  await ok();
  await ok();
  chat.reply(prompt.message_id, 'Too late?');
  await ok();
  assert.equal(hub.issues.get(1).comments.length, 1);
  assert.match(chat.sent.at(-1).text, /out of date.*not posted/);
});

test('migrate does not take the word of an author without write access for what an item waits on', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(9, { state: 'closed' });
  const issue = hub.add(1, { labels: ['blocked'], body: 'Waiting on: #9', user: outsider });
  hub.add(2, { labels: ['blocked'], body: 'Waiting on: #9' });
  for (const args of [['--apply'], ['--set', '1=waiting', '--apply']]) {
    const out = await ok('migrate', ...args);
    assert.match(out, /#1 is left as it is: its author has no write access.*--set 1=waiting:[0-9a-f]{20}/);
    assert.deepEqual(hub.names(1), ['blocked']);
  }
  assert.deepEqual(hub.names(2), [WAITS]);
  const choice = (await ok('migrate')).match(/1=waiting:[0-9a-f]+/)[0];
  // The code stands for the text that was read. Another text needs another look.
  issue.body = 'Waiting on: #9\nAnd do something else.';
  assert.match(await ok('migrate', '--set', choice, '--apply'), /#1 is left/);
  assert.deepEqual(hub.names(1), ['blocked']);
  issue.body = 'Waiting on: #9';
  assert.match(await ok('migrate', '--set', choice, '--apply'), /#1 is now waiting-on-pr/);
  assert.deepEqual(hub.names(1), [WAITS]);
});

test('migrate judges the text an item has now, not the one in the list', async (t) => {
  const { hub, ok } = await setup(t);
  const issue = hub.add(1, { labels: ['blocked'], body: 'Waiting on: #9', user: outsider });
  const choice = (await ok('migrate')).match(/1=waiting:[0-9a-f]+/)[0];
  hub.refuse = (request) => {
    if (request.startsWith('GET /collaborators/')) issue.body = 'Waiting on: #8';
  };
  assert.match(await ok('migrate', '--set', choice, '--apply'), /#1 is left/);
  assert.deepEqual(hub.names(1), ['blocked']);
});

test('a mark in a comment of somebody else does not keep a reply from being posted', async (t) => {
  const { dir, hub, chat, ok } = await setup(t);
  const issue = hub.add(1, { labels: [NEEDS] });
  await ok();
  for (let id = 0; id < 5; id++) issue.comments.push({ body: `<!-- loop-inbox:reply-${id} -->` });
  chat.reply(chat.sent[0].message_id, 'first');
  await ok();
  assert.match(issue.comments.at(-1).body, /first/);
  // What a posted comment shows does not tell the next mark.
  assert.doesNotMatch(issue.comments.at(-1).body, /reply-\d/);
  assert.ok(!issue.comments.at(-1).body.includes(readFileSync(join(dir, 'state', 'secret'), 'utf8').trim()));
  assert.equal(statSync(join(dir, 'state', 'secret')).mode & 0o077, 0);
});

test('a mark in a comment of somebody else does not hide why an item keeps waiting', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(9, { state: 'closed' });
  const issue = hub.add(1, { labels: [WAITS], body: 'Waiting on: #9', user: outsider, events: [labelledAt(2)], lastEditedAt: at(3) });
  issue.comments.push({ body: '<!-- loop-inbox:held-2 -->' });
  await ok();
  await ok();
  assert.equal(issue.comments.length, 2);
  assert.match(issue.comments[1].body, /set .*again/);
});

test('a reply that was posted but not noted is not posted again', async (t) => {
  const { dir, hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS] });
  await ok();
  chat.reply(chat.sent[0].message_id, 'once');
  await ok();
  rmSync(join(dir, 'state', 'offset'));
  await ok();
  assert.equal(hub.issues.get(1).comments.length, 1);
});

for (const word of ['Approve', 'Reject']) {
  test(`a reply right after ${word} is not posted, and the bot says so`, async (t) => {
    const { hub, chat, ok } = await setup(t);
    hub.add(1, { labels: [NEEDS], body: BODY });
    await ok();
    const [card] = chat.sent;
    chat.press(word);
    chat.reply(card.message_id, 'One more thing');
    await ok();
    assert.equal(hub.issues.get(1).comments.length, 1);
    assert.match(chat.sent.at(-1).text, /#1 is already (approved|rejected).*not posted/);
  });
}

test('a reply is not posted while GitHub has not taken the decision', async (t) => {
  const { hub, chat, run, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  const [card] = chat.sent;
  chat.press('Reject');
  hub.refuse = (request) => request === 'PATCH /issues/1' && [403, {}];
  await run();
  chat.reply(card.message_id, 'One more thing');
  await run();
  assert.equal(hub.issues.get(1).comments.length, 1);
  assert.match(hub.issues.get(1).comments[0].body, /Rejected/);
  assert.match(chat.sent.at(-1).text, /already rejected.*not posted/);
});

test('a waiting item can wait on an item of another repository', async (t) => {
  const { hub, ok } = await setup(t);
  // The one with the same number in its own repository must not count.
  hub.add(3, { state: 'closed' });
  hub.add(1, { labels: [WAITS], body: 'Waiting on: owner/other#3' });
  let state = 'open';
  hub.refuse = (request) => request === 'GET /repos/owner/other/issues/3' && [200, { state }];
  await ok();
  assert.deepEqual(hub.names(1), [WAITS]);
  state = 'closed';
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
  assert.match(hub.issues.get(1).comments[0].body, /owner\/other#3 is closed/);
});

for (const [name, body] of [
  ['a code block', '```text\nWaiting on: #9\n```\n'],
  ['a code block that is not closed', '~~~\nWaiting on: #9\n'],
  ['a comment', '<!--\nWaiting on: #9\n-->\n'],
]) {
  test(`a "Waiting on:" line in ${name} does not count`, async (t) => {
    const { hub, ok } = await setup(t);
    hub.add(9, { state: 'closed' });
    hub.add(1, { labels: [WAITS], body });
    hub.add(2, { labels: [WAITS], body: `${body.includes('~~~') ? '' : body}Waiting on: #9\n` });
    await ok();
    assert.deepEqual(hub.names(1), [WAITS]);
    assert.deepEqual(hub.names(2), ['ready']);
  });
}

test('a card shows only a link with https', async (t) => {
  const { hub, chat, ok } = await setup(t);
  for (const [i, link] of ['http://example.com/a', 'javascript:alert(1)', 'tg://resolve?domain=a', 'see https://example.com/a'].entries()) {
    hub.add(i + 1, { labels: [NEEDS], body: `Link: ${link}` });
  }
  hub.add(5, { labels: [NEEDS], body: 'Link: <https://example.com/a>' });
  await ok();
  const lines = chat.sent.map((card) => card.text.split('\n').slice(2));
  assert.deepEqual(lines, [1, 2, 3, 4, 5].map((n) => [...(n === 5 ? ['https://example.com/a'] : []), `https://github.com/o/r/issues/${n}`]));
});

test('Reject closes a pull request without a reason, which only issues have', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(1, { labels: [NEEDS], body: BODY, pull_request: {} });
  await ok();
  chat.press('Reject');
  const sent = [];
  hub.refuse = (request, body) => {
    if (request === 'PATCH /issues/1') sent.push(body);
  };
  await ok();
  assert.deepEqual(sent, [{ state: 'closed' }]);
  assert.equal(hub.issues.get(1).state, 'closed');
});

test('an item keeps waiting while GitHub does not say when its text was changed', async (t) => {
  const { hub, run } = await setup(t);
  hub.add(9, { state: 'closed' });
  hub.add(1, { labels: [WAITS], body: 'Waiting on: #9', user: outsider, events: [labelledAt(2)] });
  hub.refuse = (request) => request === 'POST /graphql' && [200, { data: { repository: { issueOrPullRequest: { lastEditedAt: null } } }, errors: [{ message: 'Something went wrong' }] }];
  const { code, out } = await run();
  assert.equal(code, 1);
  assert.match(out, /#1: GitHub POST \/graphql.*Something went wrong/);
  assert.deepEqual(hub.names(1), [WAITS]);
});

// Presses a button while GitHub refuses some requests, and returns the issue.
async function pressRefused({ hub, chat, run, ok }, word, refuse, more = {}) {
  const issue = hub.add(1, { labels: [NEEDS], body: BODY, ...more });
  await ok();
  chat.press(word);
  hub.refuse = refuse;
  assert.match((await run()).out, /#1 is finished later/);
  hub.refuse = () => null;
  return issue;
}
const noWrites = (request) => !request.startsWith('GET ') && [502, {}];

for (const [word, change] of [
  ['Approve', { body: 'Ask: Delete everything?' }],
  ['Approve', { title: 'Delete everything?', body: BODY }],
  ['Reject', { body: 'Ask: Delete everything?' }],
]) {
  test(`${word} does not count for a ${change.title ? 'title' : 'text'} that was changed before GitHub took it`, async (t) => {
    const box = await setup(t);
    const { hub, chat, ok } = box;
    const issue = await pressRefused(box, word, noWrites);
    Object.assign(issue, change);
    await ok();
    await ok();
    assert.deepEqual(hub.names(1), [NEEDS]);
    assert.equal(issue.state, 'open');
    assert.equal(issue.comments.length, 1);
    assert.match(issue.comments[0].body, /Telegram user 42.*not carried out.*title or text was changed/);
    assert.match(chat.edits.at(-1).text, /not carried out/);
    assert.equal(chat.sent.length, 2);
    if (!change.title) assert.match(chat.sent[1].text, /Delete everything\?/);
    chat.press('Approve');
    await ok();
    assert.deepEqual(hub.names(1), ['ready']);
  });
}

for (const [name, change, reason] of [
  ['was closed', { state: 'closed' }, /closed/],
  ['lost its label', { labels: [] }, /label was taken away/],
]) {
  test(`a late Approve does not make an item ready that ${name} in the meantime`, async (t) => {
    const box = await setup(t);
    const { hub, chat, ok } = box;
    const issue = Object.assign(await pressRefused(box, 'Approve', noWrites), change);
    const before = hub.names(1);
    await ok();
    await ok();
    assert.deepEqual(hub.names(1), before);
    assert.equal(issue.comments.length, 1);
    assert.match(issue.comments[0].body, reason);
    assert.equal(chat.sent.length, 1);
  });
}

test('an approval that is on the issue already is taken back there when the text changed before "ready"', async (t) => {
  const box = await setup(t);
  const issue = await pressRefused(box, 'Approve', (request) => request === 'POST /issues/1/labels' && [502, {}]);
  issue.body = 'Ask: Delete everything?';
  await box.ok();
  assert.deepEqual(box.hub.names(1), [NEEDS]);
  assert.match(issue.comments[0].body, /Approved/);
  assert.match(issue.comments[1].body, /not carried out/);
});

test('a text that changes while the approval is written down on the issue does not become ready', async (t) => {
  const { hub, chat, ok } = await setup(t);
  const issue = hub.add(1, { labels: [NEEDS], body: BODY });
  await ok();
  chat.press('Approve');
  hub.refuse = (request) => {
    if (request === 'POST /issues/1/comments') issue.body = 'Ask: Delete everything?';
  };
  await ok();
  assert.deepEqual(hub.names(1), [NEEDS]);
});

test('a press that no longer counts brings a new card also when GitHub takes no comment', async (t) => {
  const box = await setup(t);
  const issue = await pressRefused(box, 'Approve', noWrites);
  issue.body = 'Ask: Delete everything?';
  box.hub.refuse = (request) => request === 'POST /issues/1/comments' && [403, { message: 'Issue is locked' }];
  await box.ok();
  assert.deepEqual(box.hub.names(1), [NEEDS]);
  assert.match(box.chat.sent.at(-1).text, /Delete everything\?/);
});

// Only the label of the question is left to remove. What happens to the issue after "ready" is not undone or redone.
for (const [name, lost] of [['was set', false], ['was set, but the answer got lost', true]]) {
  test(`an approval is finished after a change of the text when "ready" ${name}`, async (t) => {
    const box = await setup(t);
    const issue = await pressRefused(box, 'Approve', (request) => {
      if (lost && request === 'POST /issues/1/labels') box.hub.issues.get(1).labels.push({ name: 'ready' });
      return request === (lost ? 'POST /issues/1/labels' : `DELETE /issues/1/labels/${NEEDS}`) && [502, {}];
    });
    issue.body = 'Ask: Something new?';
    await box.ok();
    assert.deepEqual(box.hub.names(1), ['ready']);
    assert.equal(issue.comments.length, 1);
    assert.equal(box.chat.sent.length, 1);
  });
}

test('an approval that is finished late does not set "ready" a second time', async (t) => {
  const box = await setup(t);
  const issue = await pressRefused(box, 'Approve', (request) => request.startsWith('DELETE ') && [502, {}]);
  issue.labels = [{ name: NEEDS }, { name: 'in-progress' }];
  await box.ok();
  assert.deepEqual(box.hub.names(1), ['in-progress']);
});

test('a "ready" from before the press does not stand for a text that was changed', async (t) => {
  const box = await setup(t);
  const issue = await pressRefused(box, 'Approve', noWrites, { labels: [NEEDS, 'ready'] });
  issue.body = 'Ask: Delete everything?';
  await box.ok();
  assert.deepEqual(box.hub.names(1), [NEEDS, 'ready']);
  assert.equal(box.chat.sent.length, 2);
});

test('labels count in any case of letters', async (t) => {
  const { hub, chat, ok } = await setup(t);
  hub.add(9, { state: 'closed' });
  hub.add(1, { labels: ['Needs-Decision'], body: BODY });
  hub.add(2, { labels: ['Waiting-On-PR', 'Deferred'], body: 'Waiting on: #9' });
  hub.add(3, { labels: ['Waiting-On-PR'], body: 'Waiting on: #9', user: outsider, events: [{ ...labelledAt(2), label: { name: 'Waiting-On-PR' } }] });
  await ok();
  chat.press('Approve');
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
  assert.deepEqual(hub.names(2), ['Deferred']);
  assert.deepEqual(hub.names(3), ['ready']);
});

test('an item that names too many others keeps waiting, and none of them is read', async (t) => {
  const { hub, ok } = await setup(t);
  const refs = (count) => `Waiting on: ${Array.from({ length: count }, (_, i) => `#${i + 100}`).join(', ')}`;
  for (let i = 0; i < 21; i++) hub.add(i + 100, { state: 'closed' });
  const many = hub.add(1, { labels: [WAITS], body: refs(21) });
  const read = [];
  hub.refuse = (request) => {
    if (/^GET \/issues\/1\d\d$/.test(request)) read.push(request);
  };
  await ok();
  await ok();
  assert.deepEqual(hub.names(1), [WAITS]);
  assert.deepEqual(read, []);
  assert.equal(many.comments.length, 1);
  assert.match(many.comments[0].body, /more than 20/);
  many.body = refs(20);
  await ok();
  assert.deepEqual(hub.names(1), ['ready']);
});

test('the items after one that is still open are not read', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(8);
  hub.add(9, { state: 'closed' });
  hub.add(1, { labels: [WAITS], body: 'Waiting on: #8, #9' });
  const read = [];
  hub.refuse = (request) => {
    if (request.startsWith('GET /issues/')) read.push(request);
  };
  await ok();
  assert.deepEqual(read, ['GET /issues/8']);
});

test('migrate sorts the other items when GitHub refuses one', async (t) => {
  const { hub, run } = await setup(t);
  hub.add(1, { labels: ['blocked'], body: 'Ask: One?' });
  hub.add(2, { labels: ['blocked'], body: 'Ask: Two?' });
  hub.refuse = (request) => request === 'POST /issues/1/labels' && [403, {}];
  const { code, out } = await run('migrate', '--apply');
  assert.equal(code, 1);
  assert.match(out, /#1: GitHub POST/);
  assert.doesNotMatch(out, /#1 is now/);
  assert.deepEqual(hub.names(1), ['blocked']);
  assert.deepEqual(hub.names(2), [NEEDS]);
});

test('a mark of one item does not count on another one', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(9, { state: 'closed' });
  const held = { labels: [WAITS], body: 'Waiting on: #9', user: outsider, events: [] };
  const one = hub.add(1, held);
  await ok();
  const two = hub.add(2, held);
  two.comments.push({ body: one.comments[0].body });
  await ok();
  assert.equal(two.comments.length, 2);
});

test('a waiting item that a bot labelled itself keeps waiting when its text was changed after that', async (t) => {
  const { hub, ok } = await setup(t);
  hub.add(9, { state: 'closed' });
  const issue = hub.add(1, { labels: [WAITS], body: 'Waiting on: #9', user: { login: 'helper[bot]', type: 'Bot' }, events: [labelledAt(2, 'helper[bot]')], lastEditedAt: at(3) });
  await ok();
  assert.deepEqual(hub.names(1), [WAITS]);
  assert.match(issue.comments[0].body, /changed after the label was set/);
});
