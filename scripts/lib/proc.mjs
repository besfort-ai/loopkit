// Processes, git and the mailbox, shared by the loop scripts.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIL = join(dirname(fileURLToPath(import.meta.url)), '..', 'loop-mail.mjs');
const OUTPUT_TAIL = 4000;

export const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
export const tail = (text) => (text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text);
export const oneLine = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 120);

export function loadConfig(path, { defaults, required, paths }) {
  const config = { ...defaults, ...JSON.parse(readFileSync(path, 'utf8')) };
  const missing = required.filter((key) => !config[key]);
  if (missing.length) throw new Error(`${path} lacks ${missing.join(', ')}`);
  for (const key of paths) config[key] = resolve(dirname(path), config[key]);
  return config;
}

// Wraps text for a prompt. The random code keeps text from closing its own tag and posing as another part.
export function fence() {
  const code = randomBytes(8).toString('hex');
  return { code, wrap: (name, text, attributes = '') => `<${name}-${code}${attributes}>\n${text}\n</${name}-${code}>` };
}

// The full name, because a tag or a branch called "origin/main" would win over the short one.
export const baseRef = (config) => `refs/remotes/origin/${config.base}`;

// Shows every change as text, whatever .gitattributes, .gitmodules or the git settings say.
export const DIFF = ['diff', '--text', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none'];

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

export function git(cwd, args, env = {}, input = '') {
  // Hooks are off because the model can write to the repo's hook folder.
  const res = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: cleanEnv({ GIT_TERMINAL_PROMPT: '0', ...env }),
    maxBuffer: 256 * 1024 * 1024,
  });
  // Cut off, for example without memory. That says nothing about the question git was asked.
  if (res.status === null) throw new Error(`git was cut off: ${res.error?.message ?? res.signal}`);
  // Only the last line break goes, because a file name may start or end with a space.
  return { ok: res.status === 0, out: res.stdout.replace(/\n$/, ''), err: res.stderr.trim() };
}

export function mustGit(cwd, args, env, input) {
  const res = git(cwd, args, env, input);
  const command = args.find((arg, i) => arg !== '-c' && args[i - 1] !== '-c');
  if (!res.ok) throw new Error(`git ${command}: ${tail(res.err)}`);
  return res.out;
}

// Runs a program in its own process group, so a timeout also ends everything it started.
export function run(command, args, { cwd, env, input = '', minutes, shell = false }) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, shell, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let timedOut = false;
    const kill = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 10_000).unref();
    }, minutes * 60_000);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const finish = (code, problem = '') => {
      clearTimeout(timer);
      kill('SIGKILL');
      const text = (chunks) => Buffer.concat(chunks).toString('utf8');
      done({ code, timedOut, stdout: text(out), stderr: text(err) + problem });
    };
    child.on('error', (e) => finish(null, e.message));
    // "exit" and not "close": a leftover child that keeps the pipe open must not block the runner.
    child.on('exit', (code) => setTimeout(() => finish(code), 100));
  });
}
