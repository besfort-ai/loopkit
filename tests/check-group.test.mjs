// What a check command leaves running in the background ends with the check.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { run } from '../scripts/lib/proc.mjs';
import { killLeftovers } from './leftovers.mjs';

const gate = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'loop-gate.mjs');
const skip = process.platform === 'win32' && 'needs process groups';
// A process that ended but was not collected yet still has a number.
const alive = (pid) => /^[^Z]/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
const until = async (ready) => {
  for (const end = Date.now() + 20_000; !ready(); ) {
    assert.ok(Date.now() < end, 'waited too long');
    await new Promise((over) => setTimeout(over, 20));
  }
};

// Starts a program in the background and goes on when it is ready. "onTerm" is what it does at SIGTERM.
const background = (onTerm, output = '>/dev/null 2>&1') =>
  `(trap '${onTerm}' TERM; : > ready; while :; do sleep 0.05; done) ${output} & echo $! > pid; while [ ! -e ready ]; do sleep 0.02; done`;

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'check-group-'));
  const pid = () => Number(readFileSync(join(dir, 'pid'), 'utf8'));
  t.after(() => {
    if (existsSync(join(dir, 'pid')) && alive(pid())) process.kill(pid(), 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, pid, has: (name) => existsSync(join(dir, name)) };
}

const check = (cwd, command) => run(command, [], { cwd, env: process.env, minutes: 1, shell: true });

test('a background program of a check gets SIGTERM when the check ends, and time to tidy up', { skip }, async (t) => {
  const s = folder(t);
  const res = await check(s.dir, background('sleep 0.2; : > tidy; exit'));
  assert.equal(res.code, 0);
  assert.ok(s.has('tidy'));
  assert.equal(alive(s.pid()), false);
});

test('a background program of a failed check that ignores SIGTERM is killed', { skip }, async (t) => {
  const s = folder(t);
  const res = await check(s.dir, `${background('')}; exit 3`);
  assert.equal(res.code, 3);
  await until(() => !alive(s.pid()));
});

const gateIn = (dir, command) => {
  writeFileSync(join(dir, 'loop.config.json'), JSON.stringify({ test: command }));
  return [gate, '--mode', 'baseline'];
};

for (const [name, output] of [['has its own output', '>/dev/null 2>&1'], ['keeps the output of the check open', '']]) {
  test(`loop-gate ends a background program that ${name}`, { skip }, async (t) => {
    const s = folder(t);
    const res = spawnSync(process.execPath, gateIn(s.dir, background('exit', output)), { cwd: s.dir, encoding: 'utf8', timeout: 30_000 });
    assert.equal(res.status, 0, res.stderr);
    await until(() => !alive(s.pid()));
  });
}

test('loop-gate passes a check that prints several megabytes', { skip }, (t) => {
  const s = folder(t);
  const res = spawnSync(process.execPath, gateIn(s.dir, 'yes | head -c 3000000'), { cwd: s.dir, encoding: 'utf8', timeout: 30_000 });
  assert.equal(res.status, 0, res.stderr);
});

test('a stopped loop-gate ends its check and does not report success', { skip }, async (t) => {
  const s = folder(t);
  const child = spawn(process.execPath, gateIn(s.dir, `${background('exit')}; : > running; sleep 30`), { cwd: s.dir, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const ended = new Promise((over) => child.once('close', over));
  await until(() => s.has('running'));
  child.kill('SIGTERM');
  assert.equal(await ended, 130);
  await until(() => !alive(s.pid()));
});

// The gate in check mode with a log, and with a stand-in for git, which "script" is the shell code of.
function gateWithGit(dir, script, flags = ['--json'], config = {}) {
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'loop.config.json'), JSON.stringify({ test: 'exit 0', log: { jsonl: 'log.jsonl' }, ...config }));
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` };
  return [process.execPath, [gate, '--mode', 'check', '--log', ...flags], { cwd: dir, env }];
}

for (const [name, script] of [
  ['SIGTERM', 'kill -s TERM $PPID'],
  ['SIGHUP', 'kill -s HUP $PPID'],
  ['Ctrl+C, which ends git too,', 'kill -s INT $PPID; kill -s INT $$'],
]) {
  test(`${name} while loop-gate looks at the diff stops it before it logs or reports`, { skip }, (t) => {
    const s = folder(t);
    const [program, args, options] = gateWithGit(s.dir, script);
    const res = spawnSync(program, args, { ...options, encoding: 'utf8', timeout: 30_000 });
    assert.equal(res.status, 130, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(s.has('log.jsonl'), false);
  });
}

for (const [mode, result, command] of [
  ['--json', 'passed', 'exit 0'],
  ['--json', 'failed', 'exit 1'],
  ['--hook-stop', 'passed', 'exit 0'],
  ['--hook-stop', 'failed', 'exit 1'],
]) {
  test(`a signal while loop-gate writes its log stops it with ${mode} after a ${result} check`, { skip }, async (t) => {
    const s = folder(t);
    // The entry names every file, so it is far longer than a pipe holds, and the gate waits until it is read.
    const [program, args, options] = gateWithGit(s.dir, 'case "$*" in *name-only*) seq 100000;; esac', [mode], {
      test: command,
      checkpoints: { protectedPaths: ['**'] },
    });
    assert.equal(spawnSync('mkfifo', [join(s.dir, 'log.jsonl')]).status, 0);
    const log = openSync(join(s.dir, 'log.jsonl'), constants.O_RDONLY | constants.O_NONBLOCK);
    t.after(() => closeSync(log));
    const buffer = Buffer.alloc(65_536);
    const read = () => {
      try {
        return readSync(log, buffer);
      } catch (e) {
        if (e.code === 'EAGAIN') return 0;
        throw e;
      }
    };
    const child = spawn(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill('SIGKILL'));
    let printed = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (printed += chunk));
    let code;
    child.once('close', (status) => (code = status));
    await until(() => read() > 0);
    child.kill('SIGTERM');
    await until(() => {
      while (read() > 0);
      return code !== undefined;
    });
    assert.equal(code, 130);
    assert.equal(printed.length, 0);
  });
}

test('the cleanup of the tests ends a program that is still running from their folder', { skip }, async (t) => {
  const s = folder(t);
  writeFileSync(join(s.dir, 'claude.mjs'), 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [join(s.dir, 'claude.mjs')], { detached: true, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const ended = new Promise((over) => child.once('exit', (code, signal) => over(signal)));
  killLeftovers(s.dir);
  assert.equal(await ended, 'SIGKILL');
});
