// Two guards of the runner against spending on work that goes nowhere. One looks at the attempts of a task, the
// other one at the last tasks: closed, it lets every task start; open, none until the cooldown is over; half open,
// one is tried, and its result decides.
const ATTEMPTS = 5;
const REPEATS = 3;
const TASKS = 5;

// Why a task makes no progress, or an empty string. "attempts" are the last refused ones, each with its failure and
// a fingerprint of the files. Times differ between two runs of the same failure, so they don't count.
export function stuckReason(attempts) {
  const recent = attempts.slice(-ATTEMPTS);
  const repeats = (values) => values.some((value) => values.filter((other) => other === value).length >= REPEATS);
  if (repeats(recent.map(({ failure }) => failure.replace(/\d+\.\d+/g, '#')))) return `the same failure came back ${REPEATS} times`;
  if (repeats(recent.map(({ files }) => files))) return `the attempts ended with the same files ${REPEATS} times`;
  return '';
}

// 0 for "failures" also ends a wait that began before, for a runner that is started again with the breaker off.
export function breakerState({ openedAt }, now, { failures, cooldownMs }) {
  if (!openedAt || !failures) return { state: 'closed' };
  return now - openedAt < cooldownMs ? { state: 'open', until: openedAt + cooldownMs } : { state: 'half-open' };
}

// Returns what to remember after a task. "failures" of the last tasks open the breaker, and 0 switches it off.
export function recordOutcome(data, failed, now, { failures }) {
  if (!failures) return {};
  if (data.openedAt) return failed ? { openedAt: now } : {};
  const outcomes = [...(data.outcomes ?? []), failed].slice(-Math.max(TASKS, failures));
  return failed && outcomes.filter(Boolean).length >= failures ? { openedAt: now } : { outcomes };
}
