#!/usr/bin/env node
// Zero-dependency deterministic gate and hook runner for loopkit.
// Usage:
//   node scripts/loop-gate.mjs [--mode baseline|check] [--config loop.config.json] [--json] [--log]
//   node scripts/loop-gate.mjs --hook-stop
//   node scripts/loop-gate.mjs --hook-pre-commit
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { run, stopOnSignal } from './lib/proc.mjs';

const DEFAULT_PROTECTED_HYBRID = [
  '.github/**',
  'auth/**',
  'migrations/**',
  'package.json',
  'package-lock.json',
];

const BINARY_SNIFF_BYTES = 8192;
const JSON_OUTPUT_TAIL_CHARS = 4000;
const HOOK_OUTPUT_TAIL_CHARS = 1000;

function failUsage(message) {
  console.error(`loopkit: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    mode: 'check',
    config: 'loop.config.json',
    json: false,
    log: false,
    hookStop: false,
    hookPreCommit: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        failUsage('missing value for --mode (expected "baseline" or "check")');
      }
      opts.mode = val;
    } else if (a === '--config') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        failUsage('missing value for --config');
      }
      opts.config = val;
    } else if (a === '--json') opts.json = true;
    else if (a === '--log') opts.log = true;
    else if (a === '--hook-stop') opts.hookStop = true;
    else if (a === '--hook-pre-commit') opts.hookPreCommit = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/loop-gate.mjs [--mode baseline|check] [--config loop.config.json] [--json] [--log] [--hook-stop] [--hook-pre-commit]'
      );
      process.exit(0);
    } else {
      failUsage(`unknown flag "${a}"`);
    }
  }
  if (opts.mode !== 'baseline' && opts.mode !== 'check') {
    failUsage(`invalid --mode "${opts.mode}" (expected "baseline" or "check")`);
  }
  return opts;
}

function readHookStdin() {
  if (process.stdin.isTTY) return null;
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8').trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tailText(text, maxChars) {
  if (!text) return '';
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

function combineOutput(res, maxChars) {
  const parts = [];
  const out = (res.stdout || '').trim();
  const err = (res.stderr || '').trim();
  if (out) parts.push(out);
  if (err) parts.push(err);
  return tailText(parts.join('\n'), maxChars);
}

function formatStep(res) {
  const step = {
    command: res.command,
    ok: res.ok,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
  };
  if (!res.ok) {
    step.stdout = tailText(res.stdout, JSON_OUTPUT_TAIL_CHARS);
    step.stderr = tailText(res.stderr, JSON_OUTPUT_TAIL_CHARS);
    step.output = combineOutput(res, JSON_OUTPUT_TAIL_CHARS);
  }
  return step;
}

function countTextFileLines(fullPath) {
  let fd;
  try {
    fd = openSync(fullPath, 'r');
    const sniff = Buffer.allocUnsafe(BINARY_SNIFF_BYTES);
    const bytesRead = readSync(fd, sniff, 0, BINARY_SNIFF_BYTES, 0);
    if (bytesRead === 0) return 0;
    if (sniff.subarray(0, bytesRead).includes(0)) return 0;
    closeSync(fd);
    fd = undefined;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }

  let buf;
  try {
    buf = readFileSync(fullPath);
  } catch {
    return 0;
  }
  if (buf.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines++;
  }
  if (buf[buf.length - 1] !== 0x0a) lines++;
  return lines;
}

function globToRegex(glob) {
  const normalized = glob.replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

async function runShell(command, cwd) {
  const start = Date.now();
  // In a process group of its own, so that what the command leaves in the background can be ended with it.
  const res = await run(command, [], { cwd, shell: true, minutes: Infinity });
  return {
    command,
    ok: res.code === 0,
    exitCode: res.code ?? 1,
    durationMs: Date.now() - start,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function getDiffStats(cwd) {
  const gitOpts = { cwd, encoding: 'utf8' };
  const names = spawnSync('git', ['diff', '--name-only', 'HEAD'], gitOpts);
  const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], gitOpts);
  const numstat = spawnSync('git', ['diff', '--numstat', 'HEAD'], gitOpts);

  const warnings = [];
  const checkGit = (label, res) => {
    if (res.status === 0) return true;
    const detail = (res.stderr || (res.error && res.error.message) || `exit ${res.status ?? 'null'}`).trim();
    warnings.push(`${label}: ${detail}`);
    return false;
  };

  const namesOk = checkGit('git diff --name-only HEAD', names);
  const untrackedOk = checkGit('git ls-files --others --exclude-standard', untracked);
  const numstatOk = checkGit('git diff --numstat HEAD', numstat);

  const files = new Set();
  const untrackedFiles = new Set();

  if (namesOk) {
    for (const line of (names.stdout || '').split(/\r?\n/)) {
      const f = line.trim();
      if (f) files.add(f.replace(/\\/g, '/'));
    }
  }

  if (untrackedOk) {
    for (const line of (untracked.stdout || '').split(/\r?\n/)) {
      const f = line.trim();
      if (f) {
        const normalized = f.replace(/\\/g, '/');
        files.add(normalized);
        untrackedFiles.add(normalized);
      }
    }
  }

  let diffLines = 0;
  if (numstatOk) {
    for (const line of (numstat.stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [added, deleted] = line.split('\t');
      const addNum = Number(added);
      const delNum = Number(deleted);
      if (added !== '-' && deleted !== '-' && Number.isFinite(addNum) && Number.isFinite(delNum)) {
        diffLines += addNum + delNum;
      }
    }
  }

  for (const f of untrackedFiles) {
    diffLines += countTextFileLines(resolve(cwd, f));
  }

  const gitOk = warnings.length === 0;
  return {
    files: [...files].sort(),
    diffLines,
    gitOk,
    gitWarning: gitOk ? null : warnings.join('; '),
  };
}

// The handler of a signal can't run during synchronous work, such as the git calls above or writing the log. This
// gives one that came in meanwhile its turn, and the handler then ends the gate. So it comes after such work and
// before every exit with a result.
const handleSignals = () => new Promise((done) => setImmediate(done));

function resolvePolicy(config) {
  const autonomy = config.autonomy || 'full';
  const cp = config.checkpoints || {};
  const defaults =
    autonomy === 'hybrid'
      ? { protectedPaths: DEFAULT_PROTECTED_HYBRID, maxDiffLines: 400 }
      : { protectedPaths: [], maxDiffLines: null };
  return {
    autonomy,
    protectedPaths: Array.isArray(cp.protectedPaths) ? cp.protectedPaths : defaults.protectedPaths,
    maxDiffLines: cp.maxDiffLines === undefined ? defaults.maxDiffLines : cp.maxDiffLines,
  };
}

function appendJsonl(config, entry, cwd) {
  const rel = (config.log && config.log.jsonl) || 'docs/loop-log.jsonl';
  const full = resolve(cwd, rel);
  mkdirSync(dirname(full), { recursive: true });
  appendFileSync(full, JSON.stringify(entry) + '\n', 'utf8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.hookPreCommit) {
    if ((process.env.LOOPKIT_ROLE || '').toLowerCase() === 'maker') {
      console.error('loopkit: maker role must never commit. Leave changes uncommitted for the checker.');
      process.exit(2);
    }
    process.exit(0);
  }

  let cwd = process.cwd();
  if (opts.hookStop) {
    const hookInput = readHookStdin();
    if (hookInput) {
      if (hookInput.stop_hook_active === true) {
        process.exit(0);
      }
      if (typeof hookInput.cwd === 'string' && hookInput.cwd.length > 0 && existsSync(hookInput.cwd)) {
        cwd = resolve(hookInput.cwd);
      }
    }
  }

  const configPath = resolve(cwd, opts.config);
  if (!existsSync(configPath)) {
    if (opts.hookStop) {
      // No loop configured in this repo; do not interfere with unrelated sessions.
      process.exit(0);
    }
    console.error(`loopkit: missing config file ${opts.config}`);
    process.exit(1);
  }

  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.error(`loopkit: invalid JSON in ${opts.config}: ${err.message}`);
    process.exit(1);
  }

  if (!config.test || typeof config.test !== 'string') {
    console.error(`loopkit: ${opts.config} must define a non-empty "test" command`);
    process.exit(1);
  }

  const startedAt = Date.now();
  const policy = resolvePolicy(config);
  // A stopped gate must not pass, so it doesn't end with 0.
  stopOnSignal({ stopSeconds: 10, exitCode: 130 });
  const testRes = await runShell(config.test, cwd);
  const buildRes = config.build ? await runShell(config.build, cwd) : null;

  let escalation = [];
  let diff = { files: [], diffLines: 0, gitOk: true, gitWarning: null };
  if (opts.mode === 'check') {
    diff = getDiffStats(cwd);
    const regexes = policy.protectedPaths.map((g) => ({ glob: g, re: globToRegex(g) }));
    const touched = diff.files.filter((f) => regexes.some((r) => r.re.test(f)));
    if (touched.length > 0) {
      escalation.push(`protected paths touched: ${touched.join(', ')}`);
    }
    if (typeof policy.maxDiffLines === 'number' && diff.diffLines > policy.maxDiffLines) {
      escalation.push(`diff size ${diff.diffLines} exceeds maxDiffLines ${policy.maxDiffLines}`);
    }
  }
  // Ctrl+C ends git as well, so the diff may be incomplete. Nothing of a stopped gate is logged or reported.
  await handleSignals();

  const ok = testRes.ok && (!buildRes || buildRes.ok);
  const failureClass = !testRes.ok ? 'test' : buildRes && !buildRes.ok ? 'build' : null;
  const result = {
    ts: new Date().toISOString(),
    mode: opts.mode,
    autonomy: policy.autonomy,
    ok,
    failureClass,
    durationMs: Date.now() - startedAt,
    test: formatStep(testRes),
    build: buildRes ? formatStep(buildRes) : null,
    diffLines: diff.diffLines,
    changedFiles: diff.files,
    gitOk: diff.gitOk,
    gitWarning: diff.gitWarning,
    escalation,
  };

  if (opts.log) {
    const logEntry = {
      ts: result.ts,
      event: opts.mode,
      autonomy: result.autonomy,
      status: ok ? (escalation.length ? 'pending_human' : 'passed') : 'failed',
      failureClass,
      durationMs: result.durationMs,
      diffLines: result.diffLines,
      escalation,
    };
    if (!diff.gitOk) {
      logEntry.gitOk = false;
      logEntry.gitWarning = diff.gitWarning;
    }
    appendJsonl(config, logEntry, cwd);
    await handleSignals();
  }

  if (opts.hookStop) {
    if (!ok) {
      const failedRes = !testRes.ok ? testRes : buildRes;
      const failed = !testRes.ok ? `test (${testRes.command})` : `build (${buildRes.command})`;
      const excerpt = combineOutput(failedRes, HOOK_OUTPUT_TAIL_CHARS);
      console.error(`loopkit gate failed on ${failed}. Fix the failure before stopping.`);
      if (excerpt) console.error(excerpt);
    }
    await handleSignals();
    process.exit(ok ? 0 : 2);
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`test  ${testRes.ok ? 'PASS' : 'FAIL'} (${testRes.durationMs}ms): ${testRes.command}`);
    if (!testRes.ok) {
      const out = combineOutput(testRes, JSON_OUTPUT_TAIL_CHARS);
      if (out) console.error(out);
    }
    if (buildRes) {
      console.log(`build ${buildRes.ok ? 'PASS' : 'FAIL'} (${buildRes.durationMs}ms): ${buildRes.command}`);
      if (!buildRes.ok) {
        const out = combineOutput(buildRes, JSON_OUTPUT_TAIL_CHARS);
        if (out) console.error(out);
      }
    }
    if (opts.mode === 'check') {
      console.log(`diff  ${diff.diffLines} lines across ${diff.files.length} file(s)`);
      if (!diff.gitOk) console.error(`warn  ${diff.gitWarning}`);
      if (escalation.length) console.log(`escalate: ${escalation.join('; ')}`);
    }
  }

  await handleSignals();
  process.exit(ok ? 0 : 1);
}

await main();
