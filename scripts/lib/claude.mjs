// Runs Claude Code headless and sorts its result.
import { cleanEnv, run, tail } from './proc.mjs';

// One headless run. Returns { kind, costUsd, reason?, answer?, text? } with kind
//   answer       the model answered in the shape of the schema
//   failed       it ran, but without a usable answer
//   over-budget  the money limit ended it. "text" is the last text of the model, if there is one
//   unavailable  usage limit, outage or sign-in: says nothing about the task, so try again later
// "spent" gets the reported cost of each run, also of one that a stop cuts off.
export async function askClaude(config, { cwd, prompt, budget, schema, minutes, model, effort, args: extra, spent = () => {} }) {
  const chosenEffort = effort ?? config.effort;
  const args = [
    '-p',
    '--output-format', 'json',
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
  const parse = (stdout) => {
    try {
      return JSON.parse(stdout);
    } catch {
      return null;
    }
  };
  const costOf = (data) => Number(data?.total_cost_usd) || 0;
  const res = await run(config.claude, args, { cwd, env, input: prompt, minutes, onStopped: (stdout) => spent(costOf(parse(stdout))) });
  const data = parse(res.stdout);
  const costUsd = costOf(data);
  spent(costUsd);
  if (res.timedOut) return { kind: 'failed', costUsd, reason: `no result after ${minutes} minutes` };
  if (!data) return { kind: 'failed', costUsd, reason: tail(res.stderr || res.stdout || `exit ${res.code}`) };
  if (data.is_error && data.terminal_reason === 'api_error') return { kind: 'unavailable', costUsd, reason: tail(String(data.result)) };
  if (data.subtype === 'error_max_budget_usd') return { kind: 'over-budget', costUsd, reason: 'the money limit for this task is used up', text: typeof data.result === 'string' ? data.result.trim() : '' };
  const answer = data.structured_output;
  if (data.is_error || !answer) return { kind: 'failed', costUsd, reason: tail(String(data.result ?? data.subtype)) };
  return { kind: 'answer', costUsd, answer };
}
