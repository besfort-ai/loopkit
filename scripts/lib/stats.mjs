// The table of "loop-mail stats": what the tasks of each agent took.
// A task is a thread of the mailbox, as far as one agent worked on it. Its runs are the results that this agent
// sent for it, and what they say is added up. Only numbers, ids and names of agents and models come out.

const MAX_TOP = 5;

// Ids begin with the time.
const timeOf = (id) => Date.parse(id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z.*$/, '$1-$2-$3T$4:$5:$6.$7Z'));

const round = (value) => Math.round(value * 10_000) / 10_000;

// Undefined when one run doesn't say it, because a part of a sum would look cheap.
const sum = (runs, name) => (runs.length && runs.every((run) => run[name] !== undefined) ? round(runs.reduce((all, run) => all + run[name], 0)) : undefined);

function spread(values) {
  const sorted = values.filter((value) => value !== undefined).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const half = sorted.length / 2;
  const middle = Number.isInteger(half) ? round((sorted[half - 1] + sorted[half]) / 2) : sorted[Math.floor(half)];
  return { middle, largest: sorted.at(-1) };
}

// "messages" are in the order of their ids. "workersOf" says which agents may work on a task.
export function stats(messages, workersOf, days) {
  const since = Date.now() - days * 24 * 3600_000;
  const workers = new Map();
  const tasks = new Map();
  const taskOf = (thread, agent) => {
    const key = `${thread} ${agent}`;
    if (!tasks.has(key)) tasks.set(key, { task: thread, agent, runs: [], rounds: 0 });
    return tasks.get(key);
  };
  // Who sent the last result of a thread, so that a review counts for the one whose change it was.
  const last = new Map();
  for (const msg of messages) {
    if (msg.type === 'task') {
      const known = workers.get(msg.thread) ?? new Set();
      workers.set(msg.thread, known);
      workersOf(msg).forEach((agent) => known.add(agent));
    }
    const isRecent = timeOf(msg.id) >= since;
    // A refused review. The publisher says it in the task that sends the change back.
    if (msg.took?.rounds !== undefined && isRecent) {
      const task = taskOf(msg.thread, last.get(msg.thread) ?? msg.to);
      task.rounds = Math.max(task.rounds, msg.took.rounds);
    }
    // Only who got a task of the thread runs it. Others, such as the publisher, report about it.
    if (msg.type === 'result' && workers.get(msg.thread)?.has(msg.from)) {
      last.set(msg.thread, msg.from);
      if (isRecent) taskOf(msg.thread, msg.from).runs.push({ outcome: msg.outcome, ...msg.took });
    }
  }

  const rows = [...tasks.values()].map(({ task, agent, runs, rounds }) => ({
    task,
    agent,
    ran: runs.length > 0,
    parked: runs.at(-1)?.outcome === 'parked',
    costUsd: sum(runs, 'costUsd'),
    minutes: sum(runs, 'minutes'),
    attempts: sum(runs, 'attempts'),
    model: runs.at(-1)?.model,
    lines: runs.at(-1)?.lines,
    rounds,
  }));

  const agents = {};
  for (const agent of [...new Set(rows.map((row) => row.agent))].sort()) {
    const own = rows.filter((row) => row.agent === agent);
    const ran = own.filter((row) => row.ran);
    agents[agent] = {
      finished: ran.filter((row) => !row.parked).length,
      parked: ran.filter((row) => row.parked).length,
      refused: own.filter((row) => row.rounds).length,
      notKnown: ran.filter((row) => row.costUsd === undefined || row.minutes === undefined).length,
      minutes: spread(ran.map((row) => row.minutes)),
      costUsd: spread(ran.map((row) => row.costUsd)),
    };
  }
  const top = rows
    .filter((row) => row.costUsd !== undefined)
    .sort((a, b) => b.costUsd - a.costUsd)
    .slice(0, MAX_TOP)
    .map(({ task, agent, costUsd, minutes, attempts, model, lines, rounds }) => ({ task, agent, costUsd, minutes, attempts, model, lines, rounds }));
  return { days, agents, top };
}

function columns(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

const known = (value, show = String) => (value === undefined || value === null ? 'not known' : show(value));
const money = (value) => value.toFixed(2);

export function statsText({ days, agents, top }) {
  if (!Object.keys(agents).length) return `No tasks in the last ${days} days.`;
  const head = ['agent', 'finished', 'parked', 'refused', 'not known', 'minutes (middle / largest)', 'USD (middle / largest)'];
  const table = Object.entries(agents).map(([agent, row]) => [
    agent,
    String(row.finished),
    String(row.parked),
    String(row.refused),
    String(row.notKnown),
    known(row.minutes, ({ middle, largest }) => `${middle} / ${largest}`),
    known(row.costUsd, ({ middle, largest }) => `${money(middle)} / ${money(largest)}`),
  ]);
  const parts = [`Tasks of the last ${days} days`, columns([head, ...table])];
  if (top.length) {
    const dear = top.map((row) => [
      row.task,
      row.agent,
      money(row.costUsd),
      known(row.minutes),
      known(row.attempts),
      known(row.model),
      known(row.lines),
      String(row.rounds),
    ]);
    parts.push('Most expensive tasks', columns([['task', 'agent', 'USD', 'minutes', 'attempts', 'model', 'lines', 'refused rounds'], ...dear]));
  }
  return parts.join('\n\n');
}
