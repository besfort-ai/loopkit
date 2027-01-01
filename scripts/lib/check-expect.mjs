// A command can end well although it did nothing, such as a test run in which every test was skipped. So a check
// can also say what has to stand in its output.
import { runInNewContext } from 'node:vm';

const KEYS = ['run', 'expect', 'atLeast'];
// How long a pattern may search one output. Some patterns take practically forever on a long one.
const SECONDS = 10;
const MAX_SHOWN = 200;

// "m", so that ^ and $ stand for the ends of a line.
const compile = (pattern) => new RegExp(pattern, 'gm');

// Turns the checks of the settings into objects with "run". Throws when one of them can't work.
export function parseChecks(checks) {
  if (!Array.isArray(checks)) throw new Error('checks must be a list');
  return checks.map((check, i) => {
    if (typeof check === 'string') return { run: check };
    const name = `check ${i + 1} of checks`;
    if (!check || typeof check !== 'object' || Array.isArray(check)) throw new Error(`${name} must be a command or an object with "run"`);
    const unknown = Object.keys(check).find((key) => !KEYS.includes(key));
    if (unknown) throw new Error(`${name} has the unknown key "${unknown}"`);
    const { run, expect, atLeast } = check;
    if (typeof run !== 'string' || !run) throw new Error(`${name} needs "run", the command`);
    if (expect === undefined) {
      if (atLeast !== undefined) throw new Error(`${name}: "atLeast" needs "expect"`);
      return { run };
    }
    if (typeof expect !== 'string' || !expect) throw new Error(`${name}: "expect" must be a pattern`);
    try {
      compile(expect);
    } catch (err) {
      throw new Error(`${name}: "expect" is not a valid pattern. ${err.message}`);
    }
    if (atLeast === undefined) return { run, expect };
    if (!Number.isFinite(atLeast)) throw new Error(`${name}: "atLeast" must be a number`);
    // With an empty alternative the pattern matches the empty text, and the result shows how many groups it has.
    if (new RegExp(`${expect}|`).exec('').length < 2) throw new Error(`${name}: "atLeast" needs a group in "expect" that holds the number`);
    return { run, expect, atLeast };
  });
}

// The last match, because a summary stands at the end. The search runs in a context of its own, because only
// there it can be stopped after a time.
function lastMatch(pattern, output, seconds) {
  const search = 'let last = null; for (const match of output.matchAll(pattern)) last = match; last';
  return runInNewContext(search, { pattern: compile(pattern), output }, { timeout: seconds * 1000 });
}

// Says in plain words why the output of a command that ended well doesn't count, or nothing.
export function unmet({ expect, atLeast }, output, seconds = SECONDS) {
  if (expect === undefined) return '';
  const shown = `"${expect.length > MAX_SHOWN ? `${expect.slice(0, MAX_SHOWN)}…` : expect}"`;
  let match;
  try {
    match = lastMatch(expect, output, seconds);
  } catch (err) {
    if (err.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
    return `the pattern ${shown} took longer than ${seconds} seconds on the output`;
  }
  if (!match) return `nothing in the output matches ${shown}`;
  if (atLeast === undefined) return '';
  const number = match[1]?.trim() ? Number(match[1]) : NaN;
  if (!Number.isFinite(number)) return `the first group of ${shown} holds no number, expected at least ${atLeast}`;
  return number >= atLeast ? '' : `${shown} found ${number}, expected at least ${atLeast}`;
}
