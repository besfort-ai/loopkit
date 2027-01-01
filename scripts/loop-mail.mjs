#!/usr/bin/env node
// Zero-dependency file mailbox so agents in separate sessions, accounts or tools can talk.
//
// Every agent writes only inside its own folders, so two agents never edit the same file:
//   mail/<from>/<id>.md            messages, written once, never changed
//   receipts/<agent>/<id>.json     what the receiver did with a message
//   status/<agent>.json            heartbeat
//   mail.json                      who exists, who may hand out tasks, who shares tasks ("teams"), limits
//   STOP                           while this file exists nobody may claim a task
//
// The sender is the folder a message sits in, never a field in its text. Give each agent its
// own OS user that can write only to its own folders and the sender cannot be faked.
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ID, hasSecret, writeAtomic } from './lib/files.mjs';
import { stats, statsText } from './lib/stats.mjs';
import { USAGE, readUsage } from './lib/usage.mjs';

const TYPES = ['task', 'question', 'answer', 'result', 'note'];
const FINAL_STATES = ['done', 'parked'];
// Begun by an agent that gave it back unfinished. Every agent that shares the work may claim it again.
const RELEASED = 'released';
// What a result reports, for programs. docs/unattended.md says what each value means.
const OUTCOMES = ['built', 'unchanged', 'merged', 'merged-needs-person', 'closed', 'waiting', 'needs-person', 'parked'];
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_BYTES = 64 * 1024;
const isPriority = (value) => Number.isInteger(value) && value >= 0 && value <= 9;

const EXIT = { usage: 1, refused: 2, taken: 3 };

class MailError extends Error {
  constructor(message, code = EXIT.refused) {
    super(message);
    this.code = code;
  }
}

function readRegular(path) {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new MailError(`${path} is not a regular file`);
  if (stat.size > MAX_BYTES) throw new MailError(`${path} is larger than ${MAX_BYTES} bytes`);
  return readFileSync(path, 'utf8');
}

function loadConfig(root) {
  const path = join(root, 'mail.json');
  if (!existsSync(path)) throw new MailError(`no mailbox in ${root} (run: loop-mail init)`, EXIT.usage);
  const config = JSON.parse(readRegular(path));
  const badAgents = !Array.isArray(config.agents) || !config.agents.every((a) => NAME.test(a));
  const isTeam = ([to, team]) => Array.isArray(team) && team.includes(to) && team.every((a) => config.agents.includes(a));
  if (badAgents || !Array.isArray(config.taskFrom) || !Object.entries(config.teams ?? {}).every(isTeam)) throw new MailError('mail.json is invalid', EXIT.usage);
  return { maxThread: 8, staleMinutes: 30, ...config };
}

// Without empty lines around it. The first line keeps its indentation, because a line can count only without one.
const trimBody = (text) => text.trimEnd().replace(/^\s*\n/, '');

function parseMessage(text, from, id) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw new MailError(`message ${id} has no header`);
  const head = {};
  for (const line of match[1].split('\n')) {
    const at = line.indexOf(': ');
    if (at > 0) head[line.slice(0, at)] = line.slice(at + 2);
  }
  // A field that doesn't fit counts as not there, so that a message is never lost over it.
  const took = Object.entries(USAGE).flatMap(([name, { key }]) => {
    const value = readUsage(name, head[key]);
    return value === undefined ? [] : [[name, value]];
  });
  return {
    id,
    from,
    to: head.to,
    type: head.type,
    thread: head.thread || id,
    subject: head.subject || '',
    ...(head.outcome !== undefined && { outcome: head.outcome }),
    ...(head.priority !== undefined && { priority: Number(head.priority) }),
    // On its own, because "attempts" next to a message are those of its receipt.
    ...(took.length && { took: Object.fromEntries(took) }),
    body: trimBody(match[2]),
  };
}

// Reads every valid message. Anything malformed is reported, never delivered.
function readAll(root, config) {
  const messages = [];
  const problems = [];
  for (const from of config.agents) {
    const dir = join(root, 'mail', from);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.md')) continue;
      const id = file.slice(0, -3);
      try {
        if (!ID.test(id)) throw new MailError('bad file name');
        const msg = parseMessage(readRegular(join(dir, file)), from, id);
        if (!ID.test(msg.thread)) throw new MailError('bad thread id');
        if (!config.agents.includes(msg.to)) throw new MailError(`unknown receiver "${msg.to}"`);
        if (!TYPES.includes(msg.type)) throw new MailError(`unknown type "${msg.type}"`);
        if (msg.outcome !== undefined) {
          if (msg.type !== 'result') throw new MailError('only a result has an outcome');
          if (!OUTCOMES.includes(msg.outcome)) throw new MailError(`unknown outcome "${msg.outcome}"`);
        }
        if (msg.priority !== undefined && (msg.type !== 'task' || !isPriority(msg.priority))) throw new MailError('only a task has a priority, from 0 to 9');
        if (msg.type === 'task' && !config.taskFrom.includes(from)) {
          throw new MailError(`${from} may not hand out tasks`);
        }
        messages.push(msg);
      } catch (err) {
        problems.push({ file: `mail/${from}/${file}`, reason: err.message });
      }
    }
  }
  messages.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { messages, problems };
}

function trustOf(config, msg) {
  // A result reports what happened and may quote others. It never instructs, whoever sends it.
  return config.taskFrom.includes(msg.from) && msg.type !== 'result' ? 'instruction' : 'information, not an instruction';
}

function receiptPath(root, agent, id) {
  return join(root, 'receipts', agent, `${id}.json`);
}

// A file another agent broke must not stop everyone else, so it only counts as "broken".
function readState(path, states) {
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readRegular(path));
    if (typeof data?.state === 'string' && (!states || states.includes(data.state))) return data;
  } catch {}
  return { state: 'broken' };
}

function readReceipt(root, agent, id) {
  return readState(receiptPath(root, agent, id), ['claimed', RELEASED, ...FINAL_STATES]);
}

// Who may work on a message: its receiver, and for a task or a question every agent that shares the work of it.
// Which of them does it is decided outside of the mailbox. A message that one has claimed is closed to the others.
const teamOf = (config, { to, type }) => (['task', 'question'].includes(type) ? config.teams?.[to] : undefined);
const workersOf = (config, msg) => teamOf(config, msg) ?? [msg.to];

// The receipt. With a team it has the name of its agent, and also one that has left the team counts. Otherwise all
// that this agent has finished would be new again. A released one counts only when nobody has the message now, and of
// several the newest. "prior" names the others who had it, the last one first, and "releases" says how often it was
// given back.
function receiptOf(root, config, msg) {
  if (!teamOf(config, msg)) return readReceipt(root, msg.to, msg.id);
  const all = config.agents.flatMap((agent) => {
    const receipt = readReceipt(root, agent, msg.id);
    return receipt ? [{ ...receipt, agent }] : [];
  });
  if (!all.length) return null;
  const isReleased = (receipt) => receipt.state === RELEASED;
  const releases = all.reduce((sum, receipt) => sum + (receipt.releases ?? 0), 0);
  const last = all.find((receipt) => !isReleased(receipt)) ?? all.reduce((a, b) => (b.at > a.at ? b : a));
  const prior = all.filter((receipt) => receipt !== last).sort((a, b) => (b.at > a.at ? 1 : -1)).map(({ agent }) => agent);
  return { ...last, ...(releases && { releases }), ...(prior.length && { prior }) };
}

function requireAgent(config, agent) {
  if (!agent) throw new MailError('say who you are: --as <agent> or LOOPKIT_AGENT', EXIT.usage);
  if (!config.agents.includes(agent)) throw new MailError(`unknown agent "${agent}"`, EXIT.usage);
  return agent;
}

function findFor(root, config, agent, id) {
  const msg = readAll(root, config).messages.find((m) => m.id === id);
  if (!msg) throw new MailError(`no message ${id}`, EXIT.usage);
  if (!workersOf(config, msg).includes(agent)) throw new MailError(`message ${id} is for ${msg.to}, not ${agent}`);
  return msg;
}

const commands = {
  init(root, opts) {
    const agents = (opts.agents || '').split(',').filter(Boolean);
    const taskFrom = (opts['task-from'] || '').split(',').filter(Boolean);
    if (agents.length < 2 || !agents.every((a) => NAME.test(a))) {
      throw new MailError('--agents needs at least two names like app,relay', EXIT.usage);
    }
    if (!taskFrom.length || !taskFrom.every((a) => agents.includes(a))) {
      throw new MailError('--task-from must name at least one of --agents', EXIT.usage);
    }
    if (existsSync(join(root, 'mail.json'))) throw new MailError(`${root} already has a mailbox`);
    const config = { agents, taskFrom, maxThread: 8, staleMinutes: 30 };
    writeAtomic(join(root, 'mail.json'), JSON.stringify(config, null, 2) + '\n', { exclusive: true });
    return { created: root, ...config };
  },

  send(root, opts) {
    const config = loadConfig(root);
    const from = requireAgent(config, opts.as);
    const { to, type, outcome } = opts;
    const subject = (opts.subject || '').trim();
    if (!config.agents.includes(to) || to === from) throw new MailError('--to must name another agent', EXIT.usage);
    if (!TYPES.includes(type)) throw new MailError(`--type must be one of ${TYPES.join(', ')}`, EXIT.usage);
    if (!subject || /[\r\n]/.test(subject)) throw new MailError('--subject must be one line', EXIT.usage);
    if (type === 'task' && !config.taskFrom.includes(from)) throw new MailError(`${from} may not hand out tasks`);
    if (outcome !== undefined) {
      if (type !== 'result') throw new MailError('--outcome is only for type result', EXIT.usage);
      if (!OUTCOMES.includes(outcome)) throw new MailError(`--outcome must be one of ${OUTCOMES.join(', ')}`, EXIT.usage);
    }

    // What a run took. A result says it, and a task that sends a refused change back.
    const usage = Object.entries(USAGE).flatMap(([name, { key }]) => {
      if (opts[key] === undefined) return [];
      if (type !== 'result' && type !== 'task') throw new MailError(`--${key} is only for type result or task`, EXIT.usage);
      if (readUsage(name, opts[key]) === undefined) throw new MailError(`--${key} must be ${name === 'model' ? 'the name of a model' : 'a number of 0 or more'}`, EXIT.usage);
      return [`${key}: ${opts[key]}\n`];
    });

    const now = new Date().toISOString().replace(/[-:.]/g, '');
    const id = `${now}-${randomBytes(4).toString('hex')}`;
    let thread = id;
    let priority = opts.priority === undefined ? undefined : Number(opts.priority || NaN);
    if (priority !== undefined && (type !== 'task' || !isPriority(priority))) throw new MailError('--priority is only for type task, from 0 to 9', EXIT.usage);
    if (opts.re) {
      const { messages } = readAll(root, config);
      const parent = messages.find((m) => m.id === opts.re);
      if (!parent) throw new MailError(`no message ${opts.re} to reply to`, EXIT.usage);
      thread = parent.thread;
      // What is left to do on a task is as urgent as the task.
      if (type === 'task') priority ??= parent.priority;
      // Two agents answering each other forever is the most expensive bug this folder can have.
      if (type !== 'result' && messages.filter((m) => m.thread === thread).length >= config.maxThread) {
        throw new MailError(`thread ${thread} reached ${config.maxThread} messages, finish or park the task`);
      }
    }
    const body = trimBody(readFileSync(0, 'utf8'));
    const text = `---\nto: ${to}\ntype: ${type}\nthread: ${thread}\nsubject: ${subject}\n${outcome ? `outcome: ${outcome}\n` : ''}${priority === undefined ? '' : `priority: ${priority}\n`}${usage.join('')}---\n${body}\n`;
    if (Buffer.byteLength(text) > MAX_BYTES) throw new MailError(`message is larger than ${MAX_BYTES} bytes`);
    if (hasSecret(text)) throw new MailError('message looks like it contains a secret');
    writeAtomic(join(root, 'mail', from, `${id}.md`), text, { exclusive: true });
    return { id, thread };
  },

  // Open messages, oldest first. A claimed one is listed too, so a restarted agent finds it again.
  inbox(root, opts) {
    const config = loadConfig(root);
    const agent = requireAgent(config, opts.as);
    const { messages, problems } = readAll(root, config);
    const open = [];
    for (const msg of messages) {
      const workers = workersOf(config, msg);
      if (!workers.includes(agent)) continue;
      const receipt = receiptOf(root, config, msg);
      const shared = workers.length > 1 && { shared: true };
      if (receipt?.state === RELEASED) {
        // New for everybody. The attempts are those of this agent alone.
        open.push({ ...msg, ...shared, state: 'new', releases: receipt.releases, attempts: readReceipt(root, agent, msg.id)?.attempts ?? 0 });
        continue;
      }
      if (receipt && (FINAL_STATES.includes(receipt.state) || (receipt.agent ?? agent) !== agent)) continue;
      open.push({ ...msg, ...shared, state: receipt?.state ?? 'new', attempts: receipt?.attempts ?? 0 });
    }
    const shares = Object.values(config.teams ?? {}).some((team) => team.length > 1 && team.includes(agent));
    return { stopped: existsSync(join(root, 'STOP')), ...(shares && { shares }), messages: open, problems };
  },

  claim(root, opts, [id]) {
    const config = loadConfig(root);
    const agent = requireAgent(config, opts.as);
    const msg = findFor(root, config, agent, id);
    if (msg.type === 'task' && existsSync(join(root, 'STOP'))) throw new MailError('STOP is set, no new work');
    const old = readReceipt(root, agent, id);
    const current = receiptOf(root, config, msg);
    const holder = (current?.state !== RELEASED && current?.agent) || agent;
    if (holder !== agent) throw new MailError(`message ${id} belongs to ${holder}`, EXIT.taken);
    if (old && FINAL_STATES.includes(old.state)) throw new MailError(`message ${id} is already ${old.state}`, EXIT.taken);
    if (old && old.state !== RELEASED && !opts.resume) throw new MailError(`message ${id} is already claimed (use --resume)`, EXIT.taken);
    const at = new Date().toISOString();
    // "since" is the first claim of this agent, which a later one keeps.
    const receipt = { state: 'claimed', attempts: (old?.attempts ?? 0) + 1, at, since: old ? old.since : at, ...(old?.releases && { releases: old.releases }) };
    try {
      writeAtomic(receiptPath(root, agent, id), JSON.stringify(receipt) + '\n', { exclusive: !old });
    } catch (err) {
      if (err.code === 'EEXIST') throw new MailError(`message ${id} is already claimed`, EXIT.taken);
      throw err;
    }
    return { ...msg, trust: trustOf(config, msg), attempts: receipt.attempts, since: receipt.since };
  },

  // Gives a claimed message back unfinished, so that another agent can go on with it.
  release(root, opts, [id]) {
    const config = loadConfig(root);
    const agent = requireAgent(config, opts.as);
    const msg = findFor(root, config, agent, id);
    if (!teamOf(config, msg)) throw new MailError(`nobody shares the work on message ${id}`);
    if (existsSync(join(root, 'STOP'))) throw new MailError('STOP is set, so nobody else could go on with it');
    const old = readReceipt(root, agent, id);
    if (old?.state !== 'claimed') throw new MailError(`message ${id} is not claimed by ${agent}`, EXIT.taken);
    const receipt = { ...old, state: RELEASED, releases: (old.releases ?? 0) + 1, at: new Date().toISOString() };
    writeAtomic(receiptPath(root, agent, id), JSON.stringify(receipt) + '\n');
    return { id, ...receipt };
  },

  finish(root, opts, [id]) {
    const config = loadConfig(root);
    const agent = requireAgent(config, opts.as);
    findFor(root, config, agent, id);
    if (!FINAL_STATES.includes(opts.state)) throw new MailError(`--state must be ${FINAL_STATES.join(' or ')}`, EXIT.usage);
    const costUsd = opts.cost === undefined ? null : Number(opts.cost);
    if (costUsd !== null && !(costUsd >= 0)) throw new MailError('--cost must be a number', EXIT.usage);
    const old = readReceipt(root, agent, id);
    if (!old) throw new MailError(`claim ${id} before finishing it`);
    if (old.state !== 'claimed') throw new MailError(`message ${id} is already ${old.state}`, EXIT.taken);
    const receipt = { ...old, state: opts.state, at: new Date().toISOString(), note: opts.note || '', costUsd, ...(opts.untouched && { untouched: true }) };
    writeAtomic(receiptPath(root, agent, id), JSON.stringify(receipt) + '\n');
    return { id, ...receipt };
  },

  thread(root, opts, [id]) {
    const config = loadConfig(root);
    const { messages } = readAll(root, config);
    const msg = messages.find((m) => m.id === id);
    if (!msg) throw new MailError(`no message ${id}`, EXIT.usage);
    return messages
      .filter((m) => m.thread === msg.thread)
      .map((m) => ({ ...m, trust: trustOf(config, m), receipt: receiptOf(root, config, m) }));
  },

  // Every message with its receipt, and what could not be read, for a program that has to know all threads.
  all(root) {
    const config = loadConfig(root);
    const { messages, problems } = readAll(root, config);
    return { messages: messages.map((m) => ({ ...m, receipt: receiptOf(root, config, m) })), problems, ...(config.teams && { teams: config.teams }) };
  },

  // What the tasks of the last days took, from the fields of the results.
  stats(root, opts) {
    const config = loadConfig(root);
    const days = opts.days === undefined ? 7 : Number(opts.days || NaN);
    if (!(days > 0)) throw new MailError('--days must be a number above 0', EXIT.usage);
    const data = stats(readAll(root, config).messages, (msg) => workersOf(config, msg), days);
    return opts.json ? data : statsText(data);
  },

  beat(root, opts) {
    const config = loadConfig(root);
    const agent = requireAgent(config, opts.as);
    if (!opts.state) throw new MailError('--state is required, for example idle or working', EXIT.usage);
    let team;
    try {
      team = opts.team && JSON.parse(opts.team);
    } catch {
      throw new MailError('--team must be JSON', EXIT.usage);
    }
    const beat = { state: opts.state, note: opts.note || '', ...(team && { team }), at: new Date().toISOString() };
    writeAtomic(join(root, 'status', `${agent}.json`), JSON.stringify(beat) + '\n');
    return beat;
  },

  // One look for the overseer: who is alive, what is open, what was parked, what it cost.
  status(root) {
    const config = loadConfig(root);
    const { messages, problems } = readAll(root, config);
    const agents = {};
    for (const agent of config.agents) {
      const path = join(root, 'status', `${agent}.json`);
      const beat = readState(path);
      const age = beat?.at ? (Date.now() - Date.parse(beat.at)) / 60000 : null;
      const row = { beat, stale: age === null || age > config.staleMinutes, new: 0, claimed: 0, done: 0, parked: 0, broken: 0, costUsd: 0 };
      for (const msg of messages) {
        const receipt = receiptOf(root, config, msg);
        const isNew = !receipt || receipt.state === RELEASED;
        if (((!isNew && receipt.agent) || msg.to) !== agent) continue;
        row[isNew ? 'new' : receipt.state] += 1;
        row.costUsd += Number(receipt?.costUsd) || 0;
      }
      agents[agent] = row;
    }
    return { stopped: existsSync(join(root, 'STOP')), agents, problems };
  },
};

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      as: { type: 'string' },
      agents: { type: 'string' },
      'task-from': { type: 'string' },
      to: { type: 'string' },
      type: { type: 'string' },
      subject: { type: 'string' },
      outcome: { type: 'string' },
      re: { type: 'string' },
      state: { type: 'string' },
      note: { type: 'string' },
      team: { type: 'string' },
      priority: { type: 'string' },
      cost: { type: 'string' },
      // For "finish": this agent did nothing for the message, so whoever had it before has the newest work.
      untouched: { type: 'boolean' },
      resume: { type: 'boolean' },
      ...Object.fromEntries(Object.values(USAGE).map(({ key }) => [key, { type: 'string' }])),
      days: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const [name, ...rest] = positionals;
  if (!Object.hasOwn(commands, name ?? '')) {
    throw new MailError(`usage: loop-mail <${Object.keys(commands).join('|')}> [options]`, EXIT.usage);
  }
  const root = resolve(values.root || process.env.LOOPKIT_MAIL || '.loop-mail');
  values.as ??= process.env.LOOPKIT_AGENT;
  const out = commands[name](root, values, rest);
  console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
}

try {
  main();
} catch (err) {
  console.error(`loop-mail: ${err.message}`);
  process.exit(err instanceof MailError ? err.code : EXIT.usage);
}
