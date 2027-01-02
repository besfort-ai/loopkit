// Several agents for one repository: who builds a task and who reviews a change. Only the publisher decides that. It
// writes it next to the visibilityFile, where nobody else can write, so nothing is ever given out twice. Each agent
// writes only in its own folder. What it leaves there is data for the others until they have checked it.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { future, isBusy, limitedUntil, otherWants, weekLeft } from './account.mjs';
import { writeAtomic } from './files.mjs';
import { readRegular } from './outbox.mjs';
import { mail } from './proc.mjs';
import { MAX_TAKEOVERS, checkMinutes, isLong } from './takeover.mjs';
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
  if (!config.reviewers && Array.isArray(config.builders) && !config.builders.some((one) => one && typeof one === 'object')) {
    const ok = config.builders.length > 0 && config.builders.every((one) => typeof one === 'string' && NAME.test(one));
    if (!ok) throw new Error('builders has to be a non-empty list of agent names like ["agent1", "agent2"]');
    if (new Set(config.builders).size !== config.builders.length) throw new Error('builders names an agent twice');
    config.builder ??= config.builders[0];
    if (!config.verdicts) throw new Error(`${path} lacks verdicts`);
    return;
  }
  if (!config.builders && !config.reviewers) {
    if (!config.verdicts) throw new Error(`${path} lacks verdicts`);
    return;
  }
  // A fixed reviewer has no name here, so nobody could tell whether it wrote a change.
  if (!config.reviewers || !config.visibilityFile) throw new Error(`${path} names several agents, and that needs reviewers and visibilityFile too`);
  if (!config.builder) throw new Error(`${path} lacks builder`);
  checkMinutes(config);
  config.builders ??= [{ agent: config.builder, outbox: config.outbox }];
  for (const [list, key] of [['builders', 'outbox'], ['reviewers', 'verdicts']]) {
    const ok = Array.isArray(config[list]) && config[list].length > 0 && config[list].every((one) => NAME.test(one?.agent) && one[key] && typeof one[key] === 'string');
    if (!ok) throw new Error(`${list} has to be a list like [{ "agent": "second", "${key}": "/srv/second/${key}" }]`);
    if (config[list].some((one) => ![undefined, true, false].includes(one.fallback))) throw new Error(`fallback in ${list} has to be true or false`);
    config[list] = config[list].map((one) => ({ agent: one.agent, [key]: resolve(dirname(path), one[key]), ...(one.fallback && { fallback: true }) }));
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
    // What a reviewer reads right now. Missing with an older version, which doesn't say.
    reviewing: card?.reviewing,
    weekLeft: typeof left === 'number' && left >= 0 && left <= 100 ? left : null,
    wants: card?.wants,
  };
}

const said = new Set();
function sayOnce(text) {
  if (!said.has(text)) console.error(`${new Date().toISOString()} ${text}`);
  said.add(text);
}

// "cards" are in the order of the settings. First who has nothing to do, then who is no fallback, then who has the
// most left in the week.
export function choose(cards) {
  const free = cards.filter((card) => !card.away && !card.limitedUntil);
  const idle = free.filter((card) => !card.busy);
  const available = idle.length ? idle : free;
  const preferred = available.filter((card) => !card.fallback);
  const group = preferred.length ? preferred : available;
  if (group.length > 1 && group.some((card) => card.weekLeft === null)) {
    sayOnce('what is left of the week is not known for every agent, so the order in the settings counts');
    return group[0];
  }
  return group.reduce((best, card) => (best && best.weekLeft >= card.weekLeft ? best : card), undefined);
}

const describeWait = (cards) => cards.map(({ agent, limitedUntil: until, away }) => (until ? `${agent} (at its limit until ${until})` : away ? `${agent} (takes no work now, or its service doesn't run)` : agent)).join(', ');

export const byUrgency = (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.id < b.id ? -1 : 1);

// Everybody who worked on a task of this thread, or of one that it goes on from, also who gave one back. The newest
// branch is in the clone of the first of them. "builder" gets the tasks. It counts for a thread that the mailbox
// doesn't know any more.
export function writersOf(messages, thread, builder) {
  const writers = new Set();
  const threads = new Set([thread]);
  for (const id of threads) {
    const tasks = messages.filter((msg) => msg.thread === id && msg.type === 'task');
    const started = tasks.filter((msg) => msg.receipt);
    for (const { to, receipt } of started.toReversed()) {
      const { agent = to, prior = [], untouched } = receipt;
      for (const one of untouched ? [...prior, agent] : [agent, ...prior]) writers.add(one);
    }
    if (id !== thread && !started.length) writers.add(builder);
    for (const branch of tasks.flatMap(continuedBranches)) threads.add(branch.replace(/^task\//, ''));
  }
  return [...writers];
}

const isReleased = (msg) => msg.receipt?.state === 'released';

// The tasks and questions that nobody works on, the most urgent first. None while somebody works on one, because a
// repository has one build at a time. What follows a task that was given back waits for it, because both use one branch.
function openBuilds(messages, builder) {
  const work = messages.filter((msg) => msg.to === builder && ['task', 'question'].includes(msg.type));
  if (work.some((msg) => msg.receipt && !['done', 'parked', 'released'].includes(msg.receipt.state))) return [];
  const isFree = (msg) => isReleased(msg) || (!msg.receipt && !work.some((other) => other.thread === msg.thread && isReleased(other)));
  return work.filter(isFree).sort(byUrgency);
}

// Work on a branch goes on where the branch is. What was given back at a limit can go to everybody, unless nobody
// would be left to review it then.
function mayBuild(messages, msg, agent, reviewers) {
  const writers = writersOf(messages, msg.thread, msg.to);
  if (!isReleased(msg)) return (writers[0] ?? agent) === agent;
  return writers.includes(agent) || reviewers.some((reviewer) => reviewer !== agent && !writers.includes(reviewer));
}

// For a builder: the build that the publisher gave to it, or nothing.
export function givenBuild(config) {
  if (!config.visibilityFile) throw new Error('this agent shares its tasks with others (teams in mail.json), and that needs visibilityFile, because it reads next to it which task it gets');
  const build = readJson(teamPath(config))?.build;
  return build?.agent === config.agent ? build : null;
}

// For a builder: what it would begin next, or nothing. An agent with several repositories takes the most urgent task
// of all, so it asks for one task at a time. "ask" shows this wish to its other programs.
export function wantedBuild(config, builder, ask) {
  const { messages } = mail(config, ['all']);
  const reviewers = Object.keys(readJson(teamPath(config))?.reviewers ?? {});
  const want = limitedUntil() ? undefined : openBuilds(messages, builder).find((msg) => mayBuild(messages, msg, config.agent, reviewers));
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
  // How often each open task went to another agent at a usage limit.
  const isOpen = (id) => messages.some((msg) => msg.id === id && !['done', 'parked'].includes(msg.receipt?.state));
  const takeovers = Object.fromEntries(Object.entries(old.takeovers ?? {}).filter(([id]) => isOpen(id)));
  const reviews = Object.fromEntries(Object.entries(old.reviews ?? {}).filter(([id, turn]) => !isHandled(id) && existsSync(join(turn.outbox, `${id}.json`))));
  const told = (old.told ?? []).filter((id) => !isHandled(id));
  const builders = config.builders.map(({ agent, outbox, fallback }) => ({ ...readCard(outbox, agent), fallback }));
  const reviewers = config.reviewers.map(({ agent, verdicts, fallback }) => ({ ...readCard(verdicts, agent), fallback }));
  const folders = Object.fromEntries(config.reviewers.map(({ agent, verdicts }) => [agent, verdicts]));
  const save = () => writeAtomic(path, JSON.stringify({ reviewers: folders, reviews, told, build, takeovers }, null, 2) + '\n');
  save();
  const threadOf = (id) => messages.find((msg) => msg.id === id)?.thread;
  const canBuild = (msg, { agent }) => mayBuild(messages, msg, agent, Object.keys(folders));

  return {
    // Gives the most urgent task to an agent that asks for it. Returns what still waits, and for whom. A task that
    // was given stays given, because its agent may begin at any moment.
    giveBuild() {
      const given = messages.find((msg) => msg.id === build?.id);
      // One that was begun and given back since then has to be given again.
      const isWaiting = given && (!given.receipt || (isReleased(given) && given.receipt.releases === build.releases));
      if (isWaiting && names.includes(build.agent)) return `task ${build.id} for ${build.agent} to begin`;
      build = null;
      const open = names.length > 1 ? openBuilds(messages, config.builder) : [];
      for (const msg of open) {
        const able = builders.filter((card) => canBuild(msg, card));
        const chosen = choose(able.filter((card) => card.wants === msg.id));
        if (!chosen) continue;
        // The agents ask one after the other. So a fallback that was first waits for one that is free and has yet to ask.
        if (chosen.fallback && able.some((card) => !card.fallback && !card.away && !card.limitedUntil && !card.busy)) continue;
        build = { id: msg.id, agent: chosen.agent };
        if (isReleased(msg)) {
          const { agent: last, releases } = msg.receipt;
          if (last !== chosen.agent) takeovers[msg.id] = (takeovers[msg.id] ?? 0) + 1;
          // Where the work is, for the agent that goes on with it.
          Object.assign(build, { releases, takeovers: takeovers[msg.id] ?? 0, savedIn: config.builders.find(({ agent }) => agent === last)?.outbox });
          if (last !== chosen.agent) console.log(`${new Date().toISOString()} ${msg.id} ${chosen.agent} takes the build over from ${last}`);
        }
        break;
      }
      save();
      if (build || !open.length) return '';
      const able = builders.filter((card) => canBuild(open[0], card));
      return `task ${open[0].id} for ${describeWait(able) || `${writersOf(messages, open[0].thread, config.builder)[0]}, which has its branch and is not in builders`}`;
    },

    // Whether this agent did the task. Whoever has the folder is the author, whatever the note says.
    isFrom(id, agent) {
      const msg = messages.find((one) => one.id === id);
      const isAuthor = Boolean(msg?.receipt) && !isReleased(msg) && (msg.receipt.agent ?? msg.to) === agent;
      if (!isAuthor) sayOnce(`${id} refused what ${agent} handed over, because it is not the task of this agent`);
      return isAuthor;
    },

    // Whether the note names the thread that its task has in the mailbox. Another one would hide who worked on it.
    hasThread(note, agent) {
      const isRight = threadOf(note.id) === note.thread;
      if (!isRight) sayOnce(`${note.id} refused what ${agent} handed over, because its note names another thread than the task`);
      return isRight;
    },

    // Returns whose verdict counts ("verdicts" is the folder), and for whom the review waits. "nobody" is called once
    // when all reviewers wrote a part of the change. "hasVerdict" says whether a folder holds one for this version.
    // With "gaveUp", which says why, the change is parked.
    review(note, digest, { agent: author, outbox }, nobody, hasVerdict) {
      const thread = threadOf(note.id);
      const writers = new Set([author, ...writersOf(messages, thread, config.builder)]);
      const allowed = reviewers.filter((card) => !writers.has(card.agent));
      if (!allowed.length) {
        if (!told.includes(note.id)) {
          nobody(`${[...writers].join(' and ')} wrote it, and nobody else is in the list of reviewers`);
          told.push(note.id);
          save();
        }
        return { waits: `review of ${note.id} for an agent that didn't write it` };
      }
      const hasOther = ({ agent }) => Object.entries(reviews).some(([id, turn]) => id !== note.id && !isHandled(id) && turn.agent === agent);
      const pick = (cards) => choose(cards.map((one) => ({ ...one, busy: one.busy || hasOther(one) })));
      const turn = reviews[note.id];
      const prior = turn?.prior ?? [];
      let card = allowed.find(({ agent }) => agent === turn?.agent);
      // Without anybody who is free it stays where it is, and goes on with whoever is back first.
      if (card && isLong(config, card.limitedUntil) && !hasVerdict(folders[card.agent])) {
        const last = card;
        if (prior.length >= MAX_TAKEOVERS) return { gaveUp: `other agents took the review over ${MAX_TAKEOVERS} times at a usage limit, and ${last.agent}, which has it now, is at its limit too, until ${last.limitedUntil}` };
        card = pick(allowed.filter((one) => one !== last)) ?? last;
        if (card !== last) {
          prior.push(last.agent);
          console.log(`${new Date().toISOString()} ${note.id} ${card.agent} takes the review over from ${last.agent}`);
        }
      }
      // A review that its reviewer hasn't begun, because it is busy or gone, doesn't wait while another one is free.
      const notBegun = card && !hasVerdict(folders[card.agent]) && (card.away || (card.busy && card.reviewing !== undefined && card.reviewing !== note.id));
      if (notBegun) {
        const free = pick(allowed.filter((one) => one !== card));
        if (free && !free.busy && !hasOther(free)) {
          console.log(`${new Date().toISOString()} ${note.id} ${free.agent} takes the review over from ${card.agent}, which is ${card.away ? 'away' : 'busy'}`);
          card = free;
        }
      }
      if (!card || turn.agent !== card.agent || turn.digest !== digest) {
        card ??= pick(allowed);
        if (!card) return { waits: `review of ${note.id} for ${describeWait(allowed)}` };
        // A correction may be a little larger. A reviewer that didn't have the thread before can't know that it is one.
        const followUp = messages.some((msg) => msg.thread === thread && msg.id < note.id && isHandled(msg.id));
        reviews[note.id] = { agent: card.agent, digest, outbox, followUp, ...(prior.length && { prior }) };
        save();
      }
      for (const agent of new Set(prior)) {
        if (agent !== card.agent && folders[agent] && hasVerdict(folders[agent])) sayOnce(`${note.id} refused the late review of ${agent}, because ${card.agent} has it now`);
      }
      return { verdicts: folders[card.agent], waits: `review of ${note.id} by ${describeWait([card])}` };
    },

    // For the status: who has what, who had it before, and until when an agent is at its limit.
    view() {
      const shared = names.length > 1 ? messages.filter((msg) => msg.to === config.builder) : [];
      const begun = shared.find((msg) => msg.receipt?.state === 'claimed');
      const building = begun ? { id: begun.id, agent: begun.receipt.agent ?? begun.to } : build;
      // One that was given back has no agent until it is given again.
      const waiting = shared.filter((msg) => isReleased(msg) && msg.id !== building?.id).map(({ id }) => ({ id, agent: null }));
      const line = (kind, { id, agent }, had = []) => {
        const prior = [...new Set(had)].filter((name) => name !== agent);
        return { id, kind, agent, ...(prior.length && { prior }) };
      };
      const builds = [...(building ? [building] : []), ...waiting].map((one) => {
        const receipt = messages.find((msg) => msg.id === one.id)?.receipt;
        return line('build', one, receipt ? [...(receipt.prior ?? []), receipt.agent] : []);
      });
      const reviewing = Object.entries(reviews).filter(([id]) => !isHandled(id)).map(([id, turn]) => line('review', { id, agent: turn.agent }, turn.prior));
      const limits = [...builders, ...reviewers].filter((card) => card.limitedUntil).map((card) => [card.agent, card.limitedUntil]);
      return { work: [...builds, ...reviewing], limits: Object.fromEntries(limits) };
    },
  };
}
