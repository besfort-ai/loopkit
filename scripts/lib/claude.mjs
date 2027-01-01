// Runs Claude Code headless and sorts its result.
import { noteLimits } from './account.mjs';
import { cleanEnv, run, tail } from './proc.mjs';

// One headless run. Returns { kind, costUsd, reason?, answer?, text? } with kind
//   answer       the model answered in the shape of the schema
//   failed       it ran, but without a usable answer
//   over-budget  the money limit ended it. "text" is the last text of the model, if there is one
//   unavailable  usage limit, outage or sign-in: says nothing about the task, so try again later. "until" is when a
//                usage limit ends
// "spent" gets the reported cost of each run, also of one that a stop cuts off, and whether there was such a report.
export async function askClaude(config, { cwd, prompt, budget, schema, minutes, model, effort, args: extra, spent = () => {} }) {
  const chosenEffort = effort ?? config.effort;
  const args = [
    '-p',
    // Line by line, because only this format says until when a usage limit holds. It needs --verbose.
    '--output-format', 'stream-json', '--verbose',
    '--json-schema', JSON.stringify(schema),
    '--model', model ?? config.model,
    ...(chosenEffort ? ['--effort', chosenEffort] : []),
    '--max-budget-usd', budget.toFixed(2),
    '--permission-prompts', 'none',
    '--strict-mcp-config',
    '--no-session-persistence',
    ...extra,
  ];
  const secret = {};
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR']) {
    if (process.env[key]) secret[key] = process.env[key];
  }
  const env = cleanEnv({ ...secret, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
  const read = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const eventsOf = (stdout) => stdout.split('\n').map(read).filter((event) => typeof event === 'object' && event);
  // The last event is the result. Any other event says only that the run didn't get that far.
  const isResult = (data) => typeof data === 'object' && data !== null && !Array.isArray(data) && (data.type === 'result' || data.type === undefined);
  const parse = (stdout) => [...eventsOf(stdout), read(stdout)].findLast(isResult);
  const costOf = (data) => Number(data?.total_cost_usd) || 0;
  const tell = (data) => spent(costOf(data), Number.isFinite(data?.total_cost_usd));
  const res = await run(config.claude, args, { cwd, env, input: prompt, minutes, onStopped: (stdout) => tell(parse(stdout)) });
  const events = eventsOf(res.stdout);
  const data = parse(res.stdout);
  const refused = Boolean(data?.is_error && data.terminal_reason === 'api_error');
  // Without a result nothing is known about the limit, so what was known before stays.
  const until = data && noteLimits(events.filter((event) => event.type === 'rate_limit_event').map((event) => event.rate_limit_info), refused);
  const costUsd = costOf(data);
  tell(data);
  if (res.timedOut) return { kind: 'failed', costUsd, reason: `no result after ${minutes} minutes` };
  if (!data) return { kind: 'failed', costUsd, reason: tail(res.stderr || (events.length ? '' : res.stdout) || `exit ${res.code}`) };
  if (refused) return { kind: 'unavailable', costUsd, reason: tail(String(data.result)), until };
  if (data.subtype === 'error_max_budget_usd') return { kind: 'over-budget', costUsd, reason: 'the money limit for this task is used up', text: typeof data.result === 'string' ? data.result.trim() : '' };
  const answer = data.structured_output;
  if (data.is_error || !answer) return { kind: 'failed', costUsd, reason: tail(String(data.result ?? data.subtype)) };
  return { kind: 'answer', costUsd, answer };
}
