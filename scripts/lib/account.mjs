// What all programs of one agent know together about its sign-in: until when it is at its limit, how much of its week
// is left, whether one of them works right now, and which task each would like to begin. It is kept next to the
// sign-in, where only this agent writes. Without a right to write there, each program goes by what it saw itself.
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeAtomic } from './files.mjs';

const MINUTE = 60_000;
// A program that shows nothing for so long is gone.
const FRESH = 5 * MINUTE;
// No limit lasts longer than a week. A later time is a mistake, and nobody should wait for it.
const LONGEST = 8 * 24 * 60 * MINUTE;

const folder = () => join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || homedir(), '.claude'), 'loopkit');
const seen = {};

function note(name, data) {
  seen[name] = { ...data, at: Date.now() };
  try {
    writeAtomic(join(folder(), `${name}.json`), JSON.stringify(seen[name]) + '\n');
  } catch {}
}

function known(name) {
  let stored;
  try {
    stored = JSON.parse(readFileSync(join(folder(), `${name}.json`), 'utf8'));
  } catch {}
  return [stored, seen[name]].filter((data) => data?.at).sort((a, b) => b.at - a.at)[0] ?? {};
}

// A time from outside as ISO text, or nothing when it is over or makes no sense.
export function future(time) {
  const at = typeof time === 'number' ? time : Date.parse(time);
  return at > Date.now() && at < Date.now() + LONGEST ? new Date(at).toISOString() : '';
}

// "infos" is what Claude Code said about the limits of the plan during a run. "refused" says that the service refused
// the run. Only a refusal with the time when it ends is a limit. Without one, an outage or a short pause is meant.
// Returns until when the limit holds, or nothing if it isn't one.
export function noteLimits(infos, refused) {
  for (const info of infos) {
    const week = info?.unifiedWindows?.seven_day ?? (info?.rateLimitType === 'seven_day' ? info : null);
    if (typeof week?.utilization === 'number') note('week', { left: Math.min(100, Math.max(0, 100 - 100 * week.utilization)), until: (week.resetsAt ?? 0) * 1000 });
  }
  if (!refused) {
    if (known('limit').until) note('limit', { until: '' });
    return '';
  }
  const until = future((infos.findLast((info) => info?.status === 'rejected')?.resetsAt ?? 0) * 1000);
  if (until) note('limit', { until });
  return until;
}

export const limitedUntil = () => future(known('limit').until);

// In percent, or null when nobody has said it yet.
export function weekLeft() {
  const { left, until } = known('week');
  if (typeof left !== 'number') return null;
  return until && until < Date.now() ? 100 : left;
}

const own = { running: false, want: null };
const programs = () => join(folder(), 'programs');
const ownFile = () => join(programs(), `${process.pid}.json`);
let cleansUp = false;

// Shows what this program does. Call it again at least once a minute.
export function showProgram(change = {}) {
  if (change.want && change.want.id === own.want?.id) delete change.want;
  else if (change.want) change.want = { ...change.want, since: Date.now() };
  Object.assign(own, change);
  if (!cleansUp) process.on('exit', () => rmSync(ownFile(), { force: true }));
  cleansUp = true;
  try {
    writeAtomic(ownFile(), JSON.stringify({ ...own, at: Date.now() }) + '\n');
  } catch {}
}

function others() {
  let names = [];
  try {
    names = readdirSync(programs()).filter((name) => name.endsWith('.json') && name !== `${process.pid}.json`);
  } catch {}
  return names.flatMap((name) => {
    try {
      const data = JSON.parse(readFileSync(join(programs(), name), 'utf8'));
      if (Math.abs(Date.now() - data.at) < FRESH) return [data];
      // Left by one that was cut off.
      rmSync(join(programs(), name), { force: true });
    } catch {}
    return [];
  });
}

// Whether this agent works on anything, in any repository.
export const isBusy = () => own.running || others().some((one) => one.running);
// What its programs for other repositories would like to begin. One that waits for long, for example because nobody
// hands out work there, holds back nobody.
export const otherWants = () => others().flatMap(({ want }) => (want && Date.now() - want.since < 2 * FRESH ? [want] : []));

// Marks that this program works, for as long as "work" takes.
export async function whileRunning(work) {
  showProgram({ running: true, want: null });
  const timer = setInterval(showProgram, MINUTE);
  try {
    return await work();
  } finally {
    clearInterval(timer);
    showProgram({ running: false });
  }
}
