// Processes, git and the mailbox, shared by the loop scripts.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIL = join(dirname(fileURLToPath(import.meta.url)), '..', 'loop-mail.mjs');
const OUTPUT_TAIL = 4000;

export const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
export const tail = (text) => (text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text);
export const oneLine = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 120);

// A message of the mailbox holds 64 KB at most, with its header.
const MAX_REPORT_BYTES = 60_000;

// Puts a report together. "text" is cut as far as needed, so that "before" and "after" always fit.
export function fitReport(before, text, after) {
  const room = MAX_REPORT_BYTES - Buffer.byteLength(`${before}${after}`);
  const cut = () => `${Buffer.from(text).subarray(0, room).toString().replace(/\ufffd+$/, '')}\n[The rest is cut.]`;
  return [before, Buffer.byteLength(text) > room ? cut() : text, after].filter(Boolean).join('\n\n');
}

export function loadConfig(path, { defaults, required, paths }) {
  const config = { ...defaults, ...JSON.parse(readFileSync(path, 'utf8')) };
  const missing = required.filter((key) => !config[key]);
  if (missing.length) throw new Error(`${path} lacks ${missing.join(', ')}`);
  for (const key of paths) if (config[key]) config[key] = resolve(dirname(path), config[key]);
  // Whom forThread believes besides root. Set here, so that the file itself can't name someone else.
  config.settingsOwner = statSync(path).uid;
  return config;
}

// For every git command that makes a commit which can end up on a branch. With "signoff" it adds the line
// "Signed-off-by" with the name and email of the committer, once.
export const signoffArgs = ({ signoff }) => (signoff ? ['--signoff'] : []);

// Wraps text for a prompt. The random code keeps text from closing its own tag and posing as another part.
export function fence() {
  const code = randomBytes(8).toString('hex');
  return { code, wrap: (name, text, attributes = '') => `<${name}-${code}${attributes}>\n${text}\n</${name}-${code}>` };
}

// The full name, because a tag or a branch called "origin/main" would win over the short one.
export const baseRef = (config) => `refs/remotes/origin/${config.base}`;

// Shows every change as text, whatever .gitattributes, .gitmodules or the git settings say. The names of files
// always have the same prefixes, by which countLines() reads them.
export const DIFF = ['diff', '--text', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '--src-prefix=a/', '--dst-prefix=b/'];

// Looks for private words and codes in what would become public. Of a diff only the added lines count.
export function findForbidden(patterns, { diff = '', ...texts }) {
  const added = diff.split('\n').filter((line) => line.startsWith('+')).join('\n');
  const found = new Set();
  for (const pattern of patterns) {
    for (const match of [added, ...Object.values(texts)].join('\n').matchAll(new RegExp(pattern, 'gim'))) found.add(match[0]);
  }
  return [...found].slice(0, 20).join(', ');
}

// Only what a build needs. A key that sits in the runner's own environment stays there.
export function cleanEnv(extra = {}) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR']) if (process.env[key]) env[key] = process.env[key];
  return { ...env, ...extra };
}

export function mail(config, args, input = '') {
  const res = spawnSync(process.execPath, [MAIL, ...args, '--root', config.mail, '--as', config.agent], {
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(res.stderr.trim() || `loop-mail ${args[0]} failed`);
  return JSON.parse(res.stdout);
}

// Hooks are off because the model can write to the repo's hook folder.
const gitArgs = (args) => ['-c', 'core.hooksPath=/dev/null', ...args];
const gitEnvironment = (env) => cleanEnv({ GIT_TERMINAL_PROMPT: '0', ...env });
// Only the last line break goes, because a file name may start or end with a space.
const gitResult = (code, stdout, stderr) => ({ ok: code === 0, out: stdout.replace(/\n$/, ''), err: stderr.trim() });

export function git(cwd, args, env = {}, input = '') {
  const res = spawnSync('git', gitArgs(args), { cwd, encoding: 'utf8', input, env: gitEnvironment(env), maxBuffer: 256 * 1024 * 1024 });
  // Cut off, for example without memory. That says nothing about the question git was asked.
  if (res.status === null) throw new Error(`git was cut off: ${res.error?.message ?? res.signal}`);
  return gitResult(res.status, res.stdout, res.stderr);
}

// Something outside didn't answer. That says nothing about the task, so it is tried again later.
export class Unavailable extends Error {}

// For a command that talks to another machine, such as fetch or push. That one may never answer, so it gets
// config.networkMinutes. Then it is ended together with what it started, for example ssh. "args" begins with the
// name of the command. Only that name goes into the error, because the rest can hold an address with a token.
export async function networkGit({ networkMinutes }, cwd, args, env = {}) {
  const res = await run('git', gitArgs(args), { cwd, env: gitEnvironment(env), minutes: networkMinutes });
  if (res.timedOut) return { ok: false, timedOut: true, out: '', err: `git ${args[0]} gave no answer within ${networkMinutes} minutes` };
  if (res.code === null) throw new Error(`git was cut off: ${res.stderr.trim()}`);
  return gitResult(res.code, res.stdout, res.stderr);
}

export async function mustNetworkGit(config, cwd, args, env) {
  const res = await networkGit(config, cwd, args, env);
  if (res.timedOut) throw new Unavailable(res.err);
  if (!res.ok) throw new Error(`git ${args[0]}: ${tail(res.err)}`);
  return res.out;
}

export function mustGit(cwd, args, env, input) {
  const res = git(cwd, args, env, input);
  const command = args.find((arg, i) => arg !== '-c' && args[i - 1] !== '-c');
  if (!res.ok) throw new Error(`git ${command}: ${tail(res.err)}`);
  return res.out;
}

// What run() has started and not seen the end of yet: for each one a function that ends it.
const running = new Set();
let stopping = false;
let grace = 10;
let stopCode = 0;
// For what a program left behind in its group, after it ended.
const LEFTOVER_SECONDS = 2;

// Ctrl+C reaches only the program itself, because run() gives every child its own process group. So this ends the
// children first and then leaves. The work in progress never goes on in between, and its files stay as they are.
export function stopOnSignal({ stopSeconds, exitCode = 0 }) {
  grace = stopSeconds;
  stopCode = exitCode;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!running.size) process.exit(stopCode);
    for (const end of running) end();
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
}

// Adds the groups of everything that runs below these process groups, because Claude gives its shells groups of
// their own. Not found: a program in its own group whose parent has ended, and anything on a system without ps.
function addGroupsBelow(groups) {
  const { stdout, signal } = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // A second Ctrl+C ended ps.
  if (signal === 'SIGINT') return addGroupsBelow(groups);
  const rows = (stdout ?? '').split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const found = new Set();
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    for (const [pid, parent, group] of rows) {
      if (!(group > 1) || !(groups.has(group) || found.has(parent))) continue;
      found.add(pid);
      groups.add(group);
    }
  }
}

// Runs a program in its own process group. When it ends, what is still in that group is ended too: first with
// SIGTERM, then with SIGKILL. A timeout or a stop does the same with the program and what it started, as far as
// addGroupsBelow() finds it.
export function run(command, args, { cwd, env, input = '', minutes, shell = false, onStopped }) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, shell, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    // Both streams in the order they arrived. Whole lines only, so that one doesn't break a line of the other.
    const both = [];
    const collect = (stream, own) => {
      let open = [];
      stream.on('data', (chunk) => {
        own.push(chunk);
        const cut = chunk.lastIndexOf(10) + 1;
        if (!cut) return open.push(chunk);
        both.push(...open, chunk.subarray(0, cut));
        open = [chunk.subarray(cut)];
      });
      return () => {
        const rest = Buffer.concat(open);
        if (rest.length) both.push(rest, Buffer.from('\n'));
      };
    };
    const groups = new Set(child.pid ? [child.pid] : []);
    let timedOut = false;
    let lastCall = null;
    const kill = (signal) => {
      for (const group of groups) {
        try {
          process.kill(-group, signal);
        } catch {}
      }
    };
    const end = () => {
      if (lastCall) return;
      addGroupsBelow(groups);
      kill('SIGTERM');
      lastCall = setTimeout(() => {
        addGroupsBelow(groups);
        kill('SIGKILL');
      }, grace * 1000);
    };
    running.add(end);
    const timer =
      Number.isFinite(minutes) &&
      setTimeout(() => {
        timedOut = true;
        end();
      }, minutes * 60_000);
    const closeOut = collect(child.stdout, out);
    const closeErr = collect(child.stderr, err);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const left = () =>
      [...groups].some((group) => {
        try {
          return process.kill(-group, 0);
        } catch {
          return false;
        }
      });
    const finish = async (code, problem = '') => {
      clearTimeout(timer);
      // After a timeout or a stop they have had their SIGTERM already.
      const asked = Boolean(lastCall);
      if (asked) addGroupsBelow(groups);
      if (left()) {
        if (!asked) kill('SIGTERM');
        for (const until = Date.now() + Math.min(grace, LEFTOVER_SECONDS) * 1000; left() && Date.now() < until; ) await sleep(0.05);
      }
      clearTimeout(lastCall);
      if (lastCall) addGroupsBelow(groups);
      kill('SIGKILL');
      running.delete(end);
      const text = (chunks) => Buffer.concat(chunks).toString('utf8');
      if (stopping) {
        // The last chance to note something about this run, because nobody gets its result.
        try {
          onStopped?.(text(out));
        } catch (e) {
          console.error(`could not note the stopped run: ${e.message}`);
        }
        if (!running.size) process.exit(stopCode);
        return;
      }
      closeOut();
      closeErr();
      done({ code, timedOut, stdout: text(out), stderr: text(err) + problem, output: text(both) + problem });
    };
    child.on('error', (e) => finish(null, e.message));
    // "exit" and not "close": a leftover child that keeps the pipe open must not block the runner.
    child.on('exit', (code) => setTimeout(() => finish(code), 100));
  });
}
