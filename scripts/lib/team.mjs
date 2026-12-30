// Several agents for one repository: who builds a task and who reviews a change. Only the publisher decides that. It
// writes it next to the visibilityFile, where nobody else can write, so nothing is ever given out twice. Each agent
// writes only in its own folder. What it leaves there is data for the others until they have checked it.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { future, isBusy, limitedUntil, otherWants, weekLeft } from './account.mjs';
import { writeAtomic } from './files.mjs';
import { readRegular } from './outbox.mjs';
import { mail } from './proc.mjs';
import { continuedBranches } from './unfinished.mjs';

const AWAY = 5 * 60_000;
const MAX_JSON = 1024 * 1024;
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
// Without .json at the end, because the publisher takes every such file in an outbox for work.
const CARD = 'agent.card';

export const teamPath = (config) => config.visibilityFile.replace(/(\.json)?$/, '.team.json');

function readJson(path) {
  try {
    return JSON.parse(readRegular(path, MAX_JSON));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Checks the lists in the settings of the publisher. "path" is the file with these settings.
export function readTeam(config, path) {
  if (!config.builders && !config.reviewers) {
    if (!config.verdicts) throw new Error(`${path} lacks verdicts`);
    return;
  }
  // A fixed reviewer has no name here, so nobody could tell whether it wrote a change.
  if (!config.reviewers || !config.visibilityFile) throw new Error(`${path} names several agents, and that needs reviewers and visibilityFile too`);
  config.builders ??= [{ agent: config.builder, outbox: config.outbox }];
  for (const [list, key] of [['builders', 'outbox'], ['reviewers', 'verdicts']]) {
    const ok = Array.isArray(config[list]) && config[list].length > 0 && config[list].every((one) => NAME.test(one?.agent) && one[key] && typeof one[key] === 'string');
    if (!ok) throw new Error(`${list} has to be a list like [{ "agent": "second", "${key}": "/srv/second/${key}" }]`);
    config[list] = config[list].map((one) => ({ agent: one.agent, [key]: resolve(dirname(path), one[key]) }));
    for (const field of ['agent', key]) {
      if (new Set(config[list].map((one) => one[field])).size !== config[list].length) throw new Error(`${list} names an agent or a folder twice`);
    }
  }
  if (!config.builders.some(({ agent }) => agent === config.builder)) throw new Error(`builders has to name ${config.builder} too, because the tasks are sent to it`);
}

// What an agent says about itself, in a folder of its own.
export const writeCard = (dir, agent, more = {}) =>
  writeAtomic(join(dir, CARD), JSON.stringify({ agent, limitedUntil: limitedUntil(), busy: isBusy(), weekLeft: weekLeft(), ...more, at: new Date().toISOString() }) + '\n');

// An agent that has shown no sign of life for a while gets no work.
function readCard(dir, agent) {
  let card = null;
  try {
    card = readJson(join(dir, CARD));
  } catch {}
  const left = card?.weekLeft;
  return {
    agent,
    away: !(Math.abs(Date.now() - Date.parse(card?.at)) < AWAY) || card.agent !== agent || Boolean(card.waits),
    limitedUntil: future(card?.limitedUntil),
    busy: card?.busy === true,
    weekLeft: typeof left === 'number' && left >= 0 && left <= 100 ? left : null,
    wants: card?.wants,
  };
}

const said = new Set();
function sayOnce(text) {
  if (!said.has(text)) console.error(`${new Date().toISOString()} ${text}`);
  said.add(text);
}

// "cards" are in the order of the settings. First who has nothing to do, then who has the most left in the week.
export function choose(cards) {
  const free = cards.filter((card) => !card.away && !card.limitedUntil);
  const idle = free.filter((card) => !card.busy);
  const group = idle.length ? idle : free;
  if (group.length > 1 && group.some((card) => card.weekLeft === null)) {
    sayOnce('what is left of the week is not known for every agent, so the order in the settings counts');
    return group[0];
  }
  return group.reduce((best, card) => (best && best.weekLeft >= card.weekLeft ? best : card), undefined);
}

const describeWait = (cards) => cards.map(({ agent, limitedUntil: until, away }) => (until ? `${agent} (at its limit until ${until})` : away ? `${agent} (takes no work now, or its service doesn't run)` : agent)).join(', ');

export const byUrgency = (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.id < b.id ? -1 : 1);

// Everybody who worked on a task of this thread, or of one that it goes on from. The branch is in the clone of the
// first of them. "builder" gets the tasks. It counts for a thread that the mailbox doesn't know any more.
export function writersOf(messages, thread, builder) {
  const writers = new Set();
  const threads = new Set([thread]);
  for (const id of threads) {
    const tasks = messages.filter((msg) => msg.thread === id && msg.type === 'task');
    const started = tasks.filter((msg) => msg.receipt);
    for (const msg of started) writers.add(msg.receipt.agent ?? msg.to);
    if (id !== thread && !started.length) writers.add(builder);
    for (const branch of tasks.flatMap(continuedBranches)) threads.add(branch.replace(/^task\//, ''));
  }
  return [...writers];
}

// The tasks and questions that nobody has begun, the most urgent first. None while somebody works on one, because a
// repository has one build at a time.
function openBuilds(messages, builder) {
  const work = messages.filter((msg) => msg.to === builder && ['task', 'question'].includes(msg.type));
  if (work.some((msg) => msg.receipt && !['done', 'parked'].includes(msg.receipt.state))) return [];
  return work.filter((msg) => !msg.receipt).sort(byUrgency);
}

// Work on a branch goes on where the branch is.
function mayBuild(messages, msg, agent) {
  const [owner = agent] = writersOf(messages, msg.thread, msg.to);
  return owner === agent;
}

// For a builder: the message that the publisher gave to it.
export function givenBuild(config) {
  if (!config.visibilityFile) throw new Error('this agent shares its tasks with others (teams in mail.json), and that needs visibilityFile, because it reads next to it which task it gets');
  const build = readJson(teamPath(config))?.build;
  return build?.agent === config.agent ? build.id : '';
}

// For a builder: what it would begin next, or nothing. An agent with several repositories takes the most urgent task
// of all, so it asks for one task at a time. "ask" shows this wish to its other programs.
export function wantedBuild(config, builder, ask) {
  const { messages } = mail(config, ['all']);
  const want = limitedUntil() ? undefined : openBuilds(messages, builder).find((msg) => mayBuild(messages, msg, config.agent));
  ask(want && { id: want.id, priority: want.priority });
  return want && !isBusy() && otherWants().every((other) => byUrgency(want, other) < 0) ? want : null;
}

// For a reviewer: its name and its turns, or null when there is one fixed reviewer. It is known by its folder.
export function ownTurns(config) {
  const data = config.visibilityFile ? readJson(teamPath(config)) : null;
  if (!data) return config.onlyAssigned ? { reviews: {} } : null;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const [agent] = Object.entries(data.reviewers).find(([, verdicts]) => real(verdicts) === real(config.verdicts)) ?? [];
  return { agent, reviews: Object.fromEntries(Object.entries(data.reviews).filter(([, turn]) => agent && turn.agent === agent)) };
}

// For the publisher, once in each round. "isHandled" says whether a change is finished for the publisher.
export function teamRound(config, isHandled) {
  const path = teamPath(config);
  const { messages, teams = {} } = mail(config, ['all']);
  const names = config.builders.map(({ agent }) => agent);
  const sharing = teams[config.builder] ?? [config.builder];
  if (names.toSorted().join() !== sharing.toSorted().join()) throw new Error(`builders names ${names.join(', ')}, and mail.json lets ${sharing.join(', ')} work on the tasks of ${config.builder}. Both have to name the same agents`);
  const old = readJson(path) ?? {};
  let build = old.build ?? null;
  const reviews = Object.fromEntries(Object.entries(old.reviews ?? {}).filter(([id, turn]) => !isHandled(id) && existsSync(join(turn.outbox, `${id}.json`))));
  const told = (old.told ?? []).filter((id) => !isHandled(id));
  const builders = config.builders.map(({ agent, outbox }) => readCard(outbox, agent));
  const reviewers = config.reviewers.map(({ agent, verdicts }) => readCard(verdicts, agent));
  const folders = Object.fromEntries(config.reviewers.map(({ agent, verdicts }) => [agent, verdicts]));
  const save = () => writeAtomic(path, JSON.stringify({ reviewers: folders, reviews, told, build }, null, 2) + '\n');
  save();

  return {
    // Gives the most urgent task to an agent that asks for it. Returns what still waits, and for whom. A task that
    // was given stays given, because its agent may begin at any moment.
    giveBuild() {
      const given = messages.find((msg) => msg.id === build?.id);
      if (given && !given.receipt && names.includes(build.agent)) return `task ${build.id} for ${build.agent} to begin`;
      build = null;
      const open = names.length > 1 ? openBuilds(messages, config.builder) : [];
      for (const msg of open) {
        const chosen = choose(builders.filter((card) => card.wants === msg.id && mayBuild(messages, msg, card.agent)));
        if (!chosen) continue;
        build = { id: msg.id, agent: chosen.agent };
        break;
      }
      save();
      if (build || !open.length) return '';
      const able = builders.filter((card) => mayBuild(messages, open[0], card.agent));
      return `task ${open[0].id} for ${describeWait(able) || `${writersOf(messages, open[0].thread, config.builder)[0]}, which has its branch and is not in builders`}`;
    },

    // Whether this agent did the task. Whoever has the folder is the author, whatever the note says.
    isFrom(id, agent) {
      const msg = messages.find((one) => one.id === id);
      const isAuthor = Boolean(msg?.receipt) && (msg.receipt.agent ?? msg.to) === agent;
      if (!isAuthor) sayOnce(`${id} refused what ${agent} handed over, because it is not the task of this agent`);
      return isAuthor;
    },

    // Returns whose verdict counts ("verdicts" is the folder), and for whom the review waits. "nobody" is called once
    // when all reviewers wrote a part of the change.
    review(note, digest, { agent: author, outbox }, nobody) {
      const writers = new Set([author, ...writersOf(messages, note.thread, config.builder)]);
      const allowed = reviewers.filter((card) => !writers.has(card.agent));
      if (!allowed.length) {
        if (!told.includes(note.id)) {
          nobody(`${[...writers].join(' and ')} wrote it, and nobody else is in the list of reviewers`);
          told.push(note.id);
          save();
        }
        return { waits: `review of ${note.id} for an agent that didn't write it` };
      }
      let card = allowed.find(({ agent }) => agent === reviews[note.id]?.agent);
      if (!card || reviews[note.id].digest !== digest) {
        const hasOther = ({ agent }) => Object.entries(reviews).some(([id, turn]) => id !== note.id && !isHandled(id) && turn.agent === agent);
        card ??= choose(allowed.map((one) => ({ ...one, busy: one.busy || hasOther(one) })));
        if (!card) return { waits: `review of ${note.id} for ${describeWait(allowed)}` };
        // A correction may be a little larger. A reviewer that didn't have the thread before can't know that it is one.
        const followUp = messages.some((msg) => msg.thread === note.thread && msg.id < note.id && isHandled(msg.id));
        reviews[note.id] = { agent: card.agent, digest, outbox, followUp };
        save();
      }
      return { verdicts: folders[card.agent], waits: `review of ${note.id} by ${describeWait([card])}` };
    },

    // For the status: who has what, and until when an agent is at its limit.
    view() {
      const begun = names.length > 1 && messages.find((msg) => msg.to === config.builder && msg.receipt?.state === 'claimed');
      const building = begun ? { id: begun.id, agent: begun.receipt.agent ?? begun.to } : build;
      const reviewing = Object.entries(reviews).filter(([id]) => !isHandled(id)).map(([id, { agent }]) => ({ id, kind: 'review', agent }));
      const limits = [...builders, ...reviewers].filter((card) => card.limitedUntil).map((card) => [card.agent, card.limitedUntil]);
      return { work: [...(building ? [{ id: building.id, kind: 'build', agent: building.agent }] : []), ...reviewing], limits: Object.fromEntries(limits) };
    },
  };
}
