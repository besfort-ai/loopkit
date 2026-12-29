// The money one program may spend in any 24 hours, by the costs that Claude Code reports. They are
// kept in a file, so that a restart forgets nothing.
import { existsSync, readFileSync } from 'node:fs';
import { writeAtomic } from './files.mjs';

const DAY = 24 * 60 * 60_000;
const cents = (usd) => Math.floor(usd * 100 + 1e-6) / 100;
const usdText = (usd) => `USD ${usd.toFixed(2)}`;

export const LIMIT_SUBJECT = 'Waiting: the money limit for one day is reached';
export const limitMessage = (program, fact, until) =>
  `${fact}. ${program} waits and goes on by itself at ${until}.\n\nThe costs are the estimates that Claude Code reports, not the bill.`;

// Without config.maxDayUsd there is no limit, and nothing is read or written.
export function dayBudget(config, path) {
  const limit = config.maxDayUsd;
  if (limit === undefined) return { limit, left: () => Infinity, book() {}, tell() {}, markShort() {}, check: () => null };
  if (!Number.isFinite(limit) || limit < 0.01) throw new Error('maxDayUsd must be a number above 0 (at least 0.01), for example 20');

  // "short" names the calls that the limit has cut off before they were finished.
  const read = () => {
    const data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    const costs = (data.costs ?? []).filter((cost) => cost.at > Date.now() - DAY);
    return { told: false, short: [], ...data, costs };
  };
  const save = (data) => writeAtomic(path, JSON.stringify(data) + '\n');
  const sum = (costs) => costs.reduce((total, cost) => total + cost.usd, 0);
  const left = () => Math.max(0, cents(limit - sum(read().costs)));

  // When "need" is free again: with the oldest cost that falls out, or with as many as it takes.
  function freeAt(need) {
    const costs = read().costs.sort((a, b) => a.at - b.at);
    const found = costs.findIndex((_, i) => cents(limit - sum(costs.slice(i + 1))) >= need);
    return new Date(costs[found].at + DAY).toISOString();
  }

  return {
    limit,
    left,
    book(usd) {
      if (!(usd > 0)) return;
      const data = read();
      data.costs.push({ at: Date.now(), usd });
      save(data);
    },
    // Calls "send" once each time the limit is reached.
    tell(send) {
      const data = read();
      const reached = left() < 0.01;
      if (reached === data.told) return;
      if (reached) send(`The money limit for one day (maxDayUsd, ${usdText(limit)}) is reached`, freeAt(0.01));
      save({ ...data, told: reached });
    },
    // A call that the limit cut off waits for all that it may cost, or it would use up each small part again.
    markShort(id) {
      const data = read();
      if (!data.short.includes(id)) save({ ...data, short: [...data.short, id] });
    },
    // Returns null when a call may start, and else why not and until when.
    check(id, most) {
      const need = read().short.includes(id) ? cents(Math.min(most, limit)) : 0.01;
      const free = left();
      if (free >= need) return null;
      const until = freeAt(need);
      const why = free < 0.01 ? `The limit of ${usdText(limit)} for 24 hours is used up.` : `Only ${usdText(free)} of the limit for 24 hours is left.`;
      return { until, reason: `${why} Goes on at ${until}` };
    },
  };
}
