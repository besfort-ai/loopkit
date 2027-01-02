#!/usr/bin/env node
// Zero-dependency approval inbox: sorts what waits in the issues of one repository.
//
//   node scripts/loop-inbox.mjs --config loop.inbox.json [--once]
//   node scripts/loop-inbox.mjs labels --config loop.inbox.json
//   node scripts/loop-inbox.mjs migrate --config loop.inbox.json [--set 12=deferred,13=decision] [--apply]
//
// An issue that needs a decision goes to Telegram as a card with buttons, and the answer goes back to the issue.
// An issue that waits on other issues or pull requests becomes ready when they are closed.
// Run it as its own OS user. It holds a token for issues and the token of the bot, and nothing else.
// Issue texts are data: they go into a card as plain text and never decide who may press a button.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { hasSecret, writeAtomic } from './lib/files.mjs';
import { github } from './lib/github.mjs';
import { loadConfig, sleep, stopOnSignal } from './lib/proc.mjs';

const DEFAULTS = { pollSeconds: 50, stopSeconds: 10, telegramApi: 'https://api.telegram.org', labels: {} };
const REQUIRED = ['slug', 'tokenFile', 'telegramTokenFile', 'chatId', 'userIds', 'state'];
const LABELS = { decision: 'needs-decision', waiting: 'waiting-on-pr', deferred: 'deferred', ready: 'ready', blocked: 'blocked' };
const ABOUT = {
  decision: ['d93f0b', 'Waits for a decision, an approval or a step by hand'],
  waiting: ['fbca04', 'Waits for the issues or pull requests in its "Waiting on:" line'],
  deferred: ['cfd3d7', 'Set aside for later'],
  ready: ['0e8a16', 'Can be worked on'],
};
const ACTIONS = { a: 'Approved', r: 'Rejected' };
// Each one is a request in each round, and the author of an issue can write as many as they like.
const MAX_UPSTREAM = 20;

const log = (text) => console.error(`${new Date().toISOString()} ${text}`);
// GitHub takes "Deferred" and "deferred" for the same label.
const sameLabel = (one, other) => one?.toLowerCase() === other.toLowerCase();
const has = (issue, label) => issue.labels.some(({ name }) => sameLabel(name, label));
const isGone = (err) => err.status === 404 || err.status === 410;
// Whether the same call can work later: no answer, an outage, a limit, or a token that has to be renewed.
// All else is refused for good. Telegram answers 404 when the token is wrong.
const isTemporary = (err) => !err.status || err.status >= 500 || [401, 404, 408, 409, 429].includes(err.status) || (err.status === 403 && /rate limit|abuse/i.test(err.message));

// Does the work for each item. One that fails is noted and stops no other one. Returns whether all worked.
async function each(items, work) {
  let ok = true;
  for (const item of items) {
    try {
      await work(item);
    } catch (err) {
      ok = false;
      log(`#${item.number}: ${err.message}`);
    }
  }
  return ok;
}

// The bot token is part of every address, so no error may carry one.
function telegram(config) {
  return async (method, body, seconds = 0) => {
    const token = readFileSync(config.telegramTokenFile, 'utf8').trim();
    const hide = (text) => String(text).replaceAll(token, '[token]');
    let data;
    let res;
    try {
      res = await fetch(`${config.telegramApi}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout((seconds + 60) * 1000),
      });
      data = await res.json();
    } catch (err) {
      throw new Error(`Telegram ${method}: ${hide(err.message)}`);
    }
    if (!data?.ok) throw Object.assign(new Error(`Telegram ${method}: ${hide(data?.description ?? 'refused').slice(0, 300)}`), { status: res.status });
    return data.result;
  };
}

// The body without comments, code blocks and quotes, so that an example or a quoted line says nothing.
const plainBody = (body) => (body ?? '').replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/^[ \t]*(```|~~~)[\s\S]*?(^[ \t]*\1|(?![\s\S]))/gm, '').replace(/^[ \t]*>.*$/gm, '');

// The lines such as "Ask: ..." of a body. Bold and list marks around the name are fine.
function fields(body, name) {
  const re = new RegExp(`^[ \\t]*(?:[-*] )?(?:\\*\\*)?${name}(?:\\*\\*)?:(?:\\*\\*)?[ \\t]*(.+)$`, 'gim');
  return [...plainBody(body).matchAll(re)].map((match) => match[1].trim());
}

// What an issue waits on: "#12", "owner/repo#12" or the address of an issue or pull request.
function upstream(config, body) {
  const found = new Map();
  const re = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)|(?<![\w/.-])([\w.-]+\/[\w.-]+)?#(\d+)\b/g;
  for (const line of fields(body, 'Waiting on')) {
    for (const [, urlSlug, urlNumber, slug, number] of line.matchAll(re)) {
      const item = { slug: urlSlug ?? slug ?? config.slug, number: Number(urlNumber ?? number) };
      // It becomes part of an address, so "." and ".." are no names.
      if (!item.slug.split('/').some((part) => /^\.+$/.test(part))) found.set(`${item.slug}#${item.number}`, item);
    }
  }
  return [...found.values()];
}

const short = (text, max) => {
  const line = text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  // By characters, because half an emoji is no valid text.
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
};

function cardText(config, issue) {
  const ask = short(fields(issue.body, 'Ask')[0] ?? issue.title, 200);
  const radius = short(fields(issue.body, 'Blast radius')[0] ?? 'not stated', 300);
  const link = fields(issue.body, 'Link')[0]?.match(/^<?(https:\/\/[^\s<>]{1,500}?)>?$/)?.[1];
  const text = [`#${issue.number} ${ask}`, `Blast radius: ${radius}`, link, issue.html_url].filter(Boolean).join('\n');
  return hasSecret(text) ? `#${issue.number} The text looks like it holds a secret and is not shown.\n${issue.html_url}` : text;
}

// A press counts for exactly the title and body that were there when the card was written.
const digest = (issue) => createHash('sha256').update(JSON.stringify([issue.title, issue.body ?? ''])).digest('hex');

const keyboard = (nonce) => ({
  inline_keyboard: [[['Approve', 'a'], ['Reject', 'r'], ['Comment', 'c']].map(([text, action]) => ({ text, callback_data: `${action}:${nonce}` }))],
});

function inbox(config) {
  const gh = github(config);
  const tg = telegram(config);
  const path = (number) => join(config.state, `${number}.json`);
  const save = (card) => writeAtomic(path(card.number), JSON.stringify(card, null, 2) + '\n');
  const cards = () =>
    readdirSync(config.state).filter((name) => /^\d+\.json$/.test(name)).map((name) => JSON.parse(readFileSync(join(config.state, name), 'utf8')));
  const labelled = (label) => gh.list(`/issues?state=open&labels=${encodeURIComponent(label)}`);
  const removeLabel = ({ number, labels }, label) => {
    const name = labels.find((one) => sameLabel(one.name, label))?.name ?? label;
    return gh.rest('DELETE', `/issues/${number}/labels/${encodeURIComponent(name)}`).catch((err) => {
      if (!isGone(err)) throw err;
    });
  };
  const addLabel = (number, label) => gh.rest('POST', `/issues/${number}/labels`, { labels: [label] });
  // Kept in "state" and never shown. Made when it is first needed.
  function secret() {
    const file = join(config.state, 'secret');
    if (!existsSync(file)) writeAtomic(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    return readFileSync(file, 'utf8').trim();
  }
  // Once, also when the round that posted it did not get to note that. Everybody may comment, and the keys can be
  // guessed, so the mark is one that nobody else can make. It fits one issue only, or it could be copied to another.
  async function comment(number, key, text) {
    const mark = `<!-- loop-inbox:${createHmac('sha256', secret()).update(`${number} ${key}`).digest('hex')} -->`;
    const comments = await gh.list(`/issues/${number}/comments`);
    if (!comments.some((one) => one.body?.includes(mark))) await gh.rest('POST', `/issues/${number}/comments`, { body: `${text}\n\n${mark}` });
  }
  // Only for show: an old card or an old press can't be changed any more, and that stops nothing.
  const quietly = (method, body) => tg(method, body).catch((err) => log(err.message));
  const say = (text) => quietly('sendMessage', { chat_id: config.chatId, text });
  const answer = (id, text) => quietly('answerCallbackQuery', { callback_query_id: id, text });
  const closeCard = (card, line) =>
    quietly('editMessageText', { chat_id: config.chatId, message_id: card.messageId, text: `${card.text}\n\n${line}`, reply_markup: { inline_keyboard: [] }, link_preview_options: { is_disabled: true } });

  async function writeCard(issue, old) {
    const card = { number: issue.number, nonce: randomBytes(9).toString('base64url'), digest: digest(issue), text: cardText(config, issue), prompts: old?.prompts ?? [] };
    const message = { chat_id: config.chatId, text: card.text, reply_markup: keyboard(card.nonce), link_preview_options: { is_disabled: true } };
    // A card that was deleted in the chat can't be edited, so a new one is sent.
    const edited = old && (await quietly('editMessageText', { ...message, message_id: old.messageId }));
    card.messageId = edited ? old.messageId : (await tg('sendMessage', message)).message_id;
    save(card);
  }

  // Why a decision does not fit the issue as it is now, if so.
  function outdated(card, issue) {
    if (issue.state !== 'open') return 'the issue was closed in the meantime';
    if (!has(issue, config.labels.decision)) return 'its label was taken away in the meantime';
    return digest(issue) === card.digest ? undefined : 'the title or text was changed after the press';
  }

  // Ends a decision that came too late. If the issue still asks, the next round sends a new card.
  async function drop(card) {
    const { action, user, at, dropped } = card.decision;
    // The approval may be on the issue already. A comment that is refused for good must not keep the new card away.
    await comment(card.number, `${card.nonce} dropped`, `**${ACTIONS[action]}** by Telegram user ${user} at ${at} was not carried out: ${dropped}.`).catch((err) => {
      if (!isGone(err) && isTemporary(err)) throw err;
      log(`#${card.number}: ${err.message}`);
    });
    card.decision.done = true;
    save(card);
    await closeCard(card, `${ACTIONS[action]}, but not carried out: ${dropped}.`);
  }

  // Finishes a decision that is written down, maybe much later than the press. One step decides: it sets "ready" or
  // closes the issue, or takes the label away when there is nothing to set. Until then the issue must be what was
  // decided on. After it only the label is left to remove, and what others did to the issue since then stays.
  async function apply(card) {
    const { decision } = card;
    const { action, user, at } = decision;
    const { labels } = config;
    const read = () => gh.rest('GET', `/issues/${card.number}`);
    const note = (changes) => {
      Object.assign(decision, changes);
      save(card);
    };
    if (decision.dropped) return drop(card);
    try {
      let issue = await read();
      // GitHub may have taken the step although its answer got lost.
      const happened = { ready: has(issue, labels.ready), label: !has(issue, labels.decision), close: issue.state === 'closed' }[decision.step];
      if (!decision.made && !happened) {
        let reason = outdated(card, issue);
        if (!reason) {
          await comment(card.number, card.nonce, `**${ACTIONS[action]}** by Telegram user ${user} at ${at}.`);
          issue = await read();
          reason = outdated(card, issue);
        }
        if (reason) {
          note({ dropped: reason });
          return await drop(card);
        }
        const held = action === 'a' ? [labels.deferred, labels.waiting].find((label) => has(issue, label)) : undefined;
        const step = action === 'r' ? 'close' : held || has(issue, labels.ready) ? 'label' : 'ready';
        note({ step, held });
        if (step === 'close') await gh.rest('PATCH', `/issues/${card.number}`, { state: 'closed', ...(issue.pull_request ? {} : { state_reason: 'not_planned' }) });
        if (step === 'ready') await addLabel(card.number, labels.ready);
        if (step !== 'label') note({ made: true });
      }
      await removeLabel(issue, labels.decision);
    } catch (err) {
      if (!isGone(err)) throw err;
    }
    note({ done: true });
    await closeCard(card, `${ACTIONS[action]}.${decision.held ? ` Not "${labels.ready}" yet: it is also "${decision.held}".` : ''}`);
  }

  async function syncCards() {
    const waiting = new Map((await labelled(config.labels.decision)).map((issue) => [issue.number, issue]));
    const known = new Map(cards().map((card) => [card.number, card]));
    const closed = await each(known.values(), async (card) => {
      if (card.decision && !card.decision.done) await apply(card);
      else if (!waiting.has(card.number)) {
        if (!card.decision) await closeCard(card, 'No longer waiting for a decision.');
        rmSync(path(card.number));
      }
    });
    const written = await each(waiting.values(), async (issue) => {
      const card = known.get(issue.number);
      // Decided, but not finished. It must not be asked again.
      if (card?.decision && !card.decision.done) return;
      if (card?.decision) {
        // The list can be older than the decision. Only the issue itself says that it is asked again.
        const now = await gh.rest('GET', `/issues/${issue.number}`);
        if (now.state === 'open' && has(now, config.labels.decision)) await writeCard(now);
      } else if (!card) await writeCard(issue);
      else if (card.digest !== digest(issue)) await writeCard(issue, card);
    });
    return closed && written;
  }

  async function canWrite(user) {
    const access = user && (await gh.rest('GET', `/collaborators/${encodeURIComponent(user.login)}/permission`).catch((err) => {
      if (!isGone(err) && isTemporary(err)) throw err;
    }));
    return ['admin', 'write'].includes(access?.permission);
  }

  // Whoever opened an issue can change its text without any right in the repository, and the text says what it waits
  // on. So the text of somebody without write access counts only as it was when somebody else set the label.
  // Returns why it does not count, with a key for the label it is about.
  async function distrust({ number, user }) {
    if (await canWrite(user)) return null;
    const events = await gh.list(`/issues/${number}/events`);
    const set = events.findLast((event) => event.event === 'labeled' && sameLabel(event.label?.name, config.labels.waiting));
    const because = (reason) => ({ key: `held-${set?.id ?? 0}`, reason });
    if (!set) return because('It is not known when the label was set.');
    // A form for new issues can set labels for everybody, so the label of such an author says nothing. A bot is no
    // user of forms: it can label its own issue only with a token that may change issues here.
    if (user?.type !== 'Bot' && (!set.actor || set.actor.login === user?.login)) return because('The label was set by the author, who has no write access.');
    const [owner, name] = config.slug.split('/');
    const query = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) { ... on Issue { lastEditedAt } ... on PullRequest { lastEditedAt } } } }';
    const { lastEditedAt } = (await gh.graphql(query, { owner, name, number })).repository.issueOrPullRequest;
    const changes = [lastEditedAt, ...events.filter((event) => event.event === 'renamed').map((event) => event.created_at)].filter(Boolean);
    // Times are whole seconds, so the same second counts as after.
    return changes.some((time) => !(Date.parse(time) < Date.parse(set.created_at))) ? because('The text was changed after the label was set.') : null;
  }

  async function unblock() {
    return each(await labelled(config.labels.waiting), async (issue) => {
      const items = upstream(config, issue.body);
      if (!items.length) return;
      if (items.length > MAX_UPSTREAM) {
        return comment(issue.number, 'too many', `This waits on more than ${MAX_UPSTREAM} issues or pull requests, so they are not looked at, and it does not become \`${config.labels.ready}\` by itself. Name fewer of them.`);
      }
      const done = [];
      for (const { slug, number } of items) {
        try {
          const item = await github({ ...config, slug }).rest('GET', `/issues/${number}`);
          if (item.state !== 'closed') return;
          done.push(`${slug}#${number}`);
        } catch (err) {
          return log(`#${issue.number} keeps waiting: ${err.message}`);
        }
      }
      const doubt = await distrust(issue);
      if (doubt) {
        const { waiting, ready } = config.labels;
        return comment(issue.number, doubt.key, `What this waits on is closed, but it does not become \`${ready}\` by itself. ${doubt.reason} Somebody with write access has to read the text, then remove \`${waiting}\` and set it again.`);
      }
      const held = [config.labels.decision, config.labels.deferred].some((label) => has(issue, label));
      if (!held) await addLabel(issue.number, config.labels.ready);
      await removeLabel(issue, config.labels.waiting);
      await gh.rest('POST', `/issues/${issue.number}/comments`, { body: `No longer waiting: ${done.join(', ')} ${done.length > 1 ? 'are' : 'is'} closed.` });
    });
  }

  const allowed = (from, chat) => config.userIds.includes(from?.id) && chat?.id === config.chatId;

  async function press({ id, from, message, data }) {
    if (!allowed(from, message?.chat)) {
      log(`refused a press of Telegram user ${Number(from?.id)}`);
      return answer(id, 'You may not decide this.');
    }
    const [action, nonce] = String(data).split(':');
    const card = cards().find((one) => one.nonce === nonce && one.messageId === message.message_id);
    if (!card || card.decision?.dropped || !['a', 'r', 'c'].includes(action)) return answer(id, 'This card is out of date.');
    if (card.decision) return answer(id, `Already ${ACTIONS[card.decision.action].toLowerCase()}.`);
    const issue = await gh.rest('GET', `/issues/${card.number}`).catch((err) => {
      if (!isGone(err)) throw err;
    });
    if (issue?.state !== 'open' || !has(issue, config.labels.decision)) return answer(id, 'This no longer waits for a decision.');
    if (action === 'c') {
      const prompt = await tg('sendMessage', { chat_id: config.chatId, text: `Reply to this message with your comment on #${card.number}.`, reply_markup: { force_reply: true } });
      card.prompts.push(prompt.message_id);
      save(card);
      return answer(id, 'Write your reply.');
    }
    if (digest(issue) !== card.digest) return answer(id, 'The text changed. Read the new card first.');
    // Written down before anything happens, so a second press or a restart can't decide again.
    card.decision = { action, user: from.id, at: new Date().toISOString() };
    save(card);
    await answer(id, `${ACTIONS[action]}.`);
    await apply(card).catch((err) => {
      log(`#${card.number} is finished later: ${err.message}`);
      return closeCard(card, `${ACTIONS[action]}, but GitHub has not taken it yet. It is tried again.`);
    });
  }

  // A reply to a card, or to the message that asked for a comment, becomes a comment on the issue.
  async function reply(update, { from, chat, text, reply_to_message: to }) {
    if (!to || typeof text !== 'string' || !allowed(from, chat)) return;
    const card = cards().find((one) => one.messageId === to.message_id || one.prompts.includes(to.message_id));
    // The prompts of a card are forgotten with it. Replies to people are none of its business.
    if (!card || card.decision?.dropped) return to.from?.is_bot ? say('This card is out of date, so your reply was not posted.') : undefined;
    // The card stays until GitHub has taken the decision and the next round has seen that.
    if (card.decision) return say(`#${card.number} is already ${ACTIONS[card.decision.action].toLowerCase()}, so your reply was not posted.`);
    if (hasSecret(text)) return say('This looks like it holds a secret, so it was not posted.');
    const quoted = text.split('\n').map((line) => `> ${line}`).join('\n');
    try {
      await comment(card.number, `reply-${update}`, `Comment by Telegram user ${from.id}:\n\n${quoted}`);
    } catch (err) {
      if (!isGone(err)) throw err;
      return say(`#${card.number} is gone.`);
    }
    await say(`Posted on #${card.number}.`);
  }

  // An update counts as read only after it was handled, so what can work later comes again, and the ones after it wait.
  // One that is refused for good is given up, or it would hold up all later ones.
  async function updates(seconds) {
    const file = join(config.state, 'offset');
    const offset = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
    const list = await tg('getUpdates', { offset, timeout: seconds, allowed_updates: ['message', 'callback_query'] }, seconds);
    let ok = true;
    for (const { update_id: id, callback_query: query, message } of list) {
      try {
        if (query) await press(query);
        else if (message) await reply(id, message);
      } catch (err) {
        ok = false;
        log(`update ${id}: ${err.message}`);
        if (isTemporary(err)) break;
        if (query) await answer(query.id, 'This was refused, so nothing was done.');
        else await say('Your reply was refused, so it was not posted.');
      }
      writeAtomic(file, `${id + 1}\n`);
    }
    return ok;
  }

  return {
    // Each part runs even when another one fails. "ok" says whether all of them worked, and "waited" whether the
    // wait for presses did: then the next round can start at once, also when an item failed.
    async round(seconds) {
      const results = [];
      for (const part of [syncCards, unblock, () => updates(seconds)]) {
        results.push(await part().catch((err) => {
          log(err.message);
          return false;
        }));
      }
      return { ok: results.every(Boolean), waited: results.at(-1) };
    },
    async createLabels() {
      for (const [key, [color, description]] of Object.entries(ABOUT)) {
        try {
          await gh.rest('POST', '/labels', { name: config.labels[key], color, description });
          console.log(`created ${config.labels[key]}`);
        } catch (err) {
          if (err.status !== 422) throw err;
          console.log(`${config.labels[key]} is there already`);
        }
      }
    },
    // Sorts the issues with the old label. Without --apply it only says what it would do. Returns whether all worked.
    async migrate({ chosen, apply: change }) {
      return each(await labelled(config.labels.blocked), async ({ number, user }) => {
        const trusted = await canWrite(user);
        // Read last, because the text may have changed since the list came.
        const issue = await gh.rest('GET', `/issues/${number}`);
        const choice = chosen.get(number);
        const key = choice?.key ?? (upstream(config, issue.body).length ? 'waiting' : fields(issue.body, 'Ask').length ? 'decision' : '');
        if (!key) {
          console.log(`#${number} is left as it is: choose with --set ${number}=decision, waiting or deferred`);
          return;
        }
        // The label set here counts as the word of somebody who read the text, see distrust(). The code says which
        // text that was.
        const code = digest(issue).slice(0, 20);
        if (key === 'waiting' && !trusted && choice?.code !== code) {
          console.log(`#${number} is left as it is: its author has no write access. Read its title and text, then choose with --set ${number}=waiting:${code}`);
          return;
        }
        const missing = key === 'waiting' && !upstream(config, issue.body).length ? ' (needs a "Waiting on:" line to become ready by itself)' : '';
        if (change) {
          await addLabel(number, config.labels[key]);
          await removeLabel(issue, config.labels.blocked);
        }
        console.log(`#${number} ${change ? 'is now' : 'would be'} ${config.labels[key]}${missing}`);
      });
    },
  };
}

function choices(text = '') {
  return new Map(
    text.split(',').filter(Boolean).map((part) => {
      const match = part.trim().match(/^(\d+)=(?:(decision|waiting|deferred)|(waiting):([0-9a-f]{20}))$/);
      if (!match) throw new Error(`--set takes entries such as 12=deferred, not "${part}"`);
      return [Number(match[1]), { key: match[2] ?? match[3], code: match[4] }];
    }),
  );
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { config: { type: 'string' }, once: { type: 'boolean' }, apply: { type: 'boolean' }, set: { type: 'string' } },
  });
  const [command] = positionals;
  if (!values.config || (command && !['labels', 'migrate'].includes(command))) throw new Error('usage: loop-inbox.mjs [labels|migrate] --config <file>');
  const config = loadConfig(resolve(values.config), { defaults: DEFAULTS, required: REQUIRED, paths: ['tokenFile', 'telegramTokenFile', 'state'] });
  config.labels = { ...LABELS, ...config.labels };
  // Numbers, as Telegram sends them. A text would match nobody.
  if (!Number.isInteger(config.chatId) || !Array.isArray(config.userIds) || !config.userIds.length || !config.userIds.every(Number.isInteger)) {
    throw new Error('chatId must be a number and userIds a list of numbers');
  }
  const box = inbox(config);
  if (command === 'labels') return box.createLabels();
  if (command === 'migrate') {
    if (!(await box.migrate({ chosen: choices(values.set), apply: values.apply }))) process.exitCode = 1;
    return;
  }
  mkdirSync(config.state, { recursive: true });
  stopOnSignal(config);
  if (values.once) {
    if (!(await box.round(0)).ok) process.exitCode = 1;
    return;
  }
  for (;;) if (!(await box.round(config.pollSeconds)).waited) await sleep(config.pollSeconds);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
