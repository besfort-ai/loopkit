import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const GATE_SCRIPT = join(REPO_ROOT, 'scripts', 'loop-gate.mjs');
const SYNC_SCRIPT = join(REPO_ROOT, 'scripts', 'sync-plugin.mjs');
const VALIDATE_SCRIPT = join(REPO_ROOT, 'scripts', 'validate.mjs');

function makeTempDir(t, prefix = 'loopkit-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runNode(scriptPath, args = [], opts = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    input: opts.input,
    encoding: 'utf8',
    stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(dir) {
  const run = (args) => {
    const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  run(['init']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Loopkit Test']);
}

function commitAll(dir, message) {
  const add = spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8' });
  assert.equal(add.status, 0, `git add failed: ${add.stderr}`);
  const commit = spawnSync('git', ['commit', '-m', message], { cwd: dir, encoding: 'utf8' });
  assert.equal(commit.status, 0, `git commit failed: ${commit.stderr}`);
}

function writeConfig(dir, config) {
  writeFileSync(join(dir, 'loop.config.json'), JSON.stringify(config, null, 2), 'utf8');
}

test('loop-gate --hook-stop exits 0 when loop.config.json is missing', (t) => {
  const dir = makeTempDir(t);
  const res = runNode(GATE_SCRIPT, ['--hook-stop'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
});

test('loop-gate --hook-stop exits 0 when stdin has stop_hook_active: true even if tests fail', (t) => {
  const dir = makeTempDir(t);
  writeConfig(dir, {
    test: 'node -e "console.error(\'boom\'); process.exit(1)"',
  });
  const res = runNode(GATE_SCRIPT, ['--hook-stop'], {
    cwd: dir,
    input: JSON.stringify({ stop_hook_active: true, cwd: dir }),
  });
  assert.equal(res.status, 0, res.stderr);
});

test('loop-gate --hook-stop respects cwd from stdin JSON and exits 0 on invalid stdin without config', (t) => {
  const emptyDir = makeTempDir(t);
  const badStdinRes = runNode(GATE_SCRIPT, ['--hook-stop'], {
    cwd: emptyDir,
    input: '{not valid json',
  });
  assert.equal(badStdinRes.status, 0, badStdinRes.stderr);

  const targetDir = makeTempDir(t);
  writeConfig(targetDir, {
    test: 'node -e "console.error(\'target-cwd-fail\'); process.exit(1)"',
  });
  const cwdRes = runNode(GATE_SCRIPT, ['--hook-stop'], {
    cwd: emptyDir,
    input: JSON.stringify({ cwd: targetDir }),
  });
  assert.equal(cwdRes.status, 2);
  assert.match(cwdRes.stderr, /target-cwd-fail/);
});

test('loop-gate --hook-stop exits 2 with failure output on stderr when test fails', (t) => {
  const dir = makeTempDir(t);
  writeConfig(dir, {
    test: 'node -e "console.log(\'test stdout detail\'); console.error(\'test stderr detail\'); process.exit(1)"',
  });
  const res = runNode(GATE_SCRIPT, ['--hook-stop'], { cwd: dir });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /loopkit gate failed on test/);
  assert.match(res.stderr, /test stdout detail/);
  assert.match(res.stderr, /test stderr detail/);
});

test('loop-gate --hook-pre-commit exits 2 for maker role and 0 otherwise', (t) => {
  const dir = makeTempDir(t);
  const makerRes = runNode(GATE_SCRIPT, ['--hook-pre-commit'], {
    cwd: dir,
    env: { ...process.env, LOOPKIT_ROLE: 'maker' },
  });
  assert.equal(makerRes.status, 2);
  assert.match(makerRes.stderr, /maker role must never commit/i);

  const checkerRes = runNode(GATE_SCRIPT, ['--hook-pre-commit'], {
    cwd: dir,
    env: { ...process.env, LOOPKIT_ROLE: 'checker' },
  });
  assert.equal(checkerRes.status, 0);

  const envWithoutRole = { ...process.env };
  delete envWithoutRole.LOOPKIT_ROLE;
  const unsetRes = runNode(GATE_SCRIPT, ['--hook-pre-commit'], {
    cwd: dir,
    env: envWithoutRole,
  });
  assert.equal(unsetRes.status, 0);
});

test('loop-gate --mode check --json --log counts tracked + untracked text lines, skips binary, flags escalations, and logs JSONL', (t) => {
  const dir = makeTempDir(t);
  initGitRepo(dir);

  writeFileSync(join(dir, 'tracked.txt'), 'line1\nline2\nline3\n', 'utf8');
  writeConfig(dir, {
    autonomy: 'hybrid',
    test: 'node -e "process.exit(0)"',
    checkpoints: {
      protectedPaths: ['auth/**'],
      maxDiffLines: 5,
    },
    log: {
      jsonl: 'docs/loop-log.jsonl',
    },
  });
  commitAll(dir, 'initial');

  // Modify tracked file: 1 deleted + 2 added = 3 diff lines
  writeFileSync(join(dir, 'tracked.txt'), 'line1\nline2-mod\nline3\nline4\n', 'utf8');

  // Add untracked text file in protected path: 4 lines (no trailing newline)
  mkdirSync(join(dir, 'auth'), { recursive: true });
  writeFileSync(join(dir, 'auth', 'guard.js'), 'a\nb\nc\nd', 'utf8');

  // Add untracked binary file containing NUL byte: must contribute 0 lines
  writeFileSync(join(dir, 'asset.bin'), Buffer.from([0x61, 0x0a, 0x00, 0x62, 0x0a, 0x63]));

  const res = runNode(GATE_SCRIPT, ['--mode', 'check', '--json', '--log'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);

  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.gitOk, true);
  assert.equal(data.gitWarning, null);
  assert.equal(data.diffLines, 7); // 3 (tracked) + 4 (untracked text) + 0 (binary)
  assert.deepEqual(data.changedFiles, ['asset.bin', 'auth/guard.js', 'tracked.txt']);
  assert.ok(
    data.escalation.some((e) => e.includes('protected paths touched') && e.includes('auth/guard.js')),
    `expected protectedPaths escalation, got: ${JSON.stringify(data.escalation)}`
  );
  assert.ok(
    data.escalation.some((e) => e.includes('maxDiffLines') && e.includes('7')),
    `expected maxDiffLines escalation, got: ${JSON.stringify(data.escalation)}`
  );

  const logPath = join(dir, 'docs', 'loop-log.jsonl');
  const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.event, 'check');
  assert.equal(entry.status, 'pending_human');
  assert.equal(entry.diffLines, 7);
  assert.equal(entry.escalation.length, 2);
});

test('loop-gate --mode check reports gitOk false outside a git repo', (t) => {
  const dir = makeTempDir(t);
  writeConfig(dir, {
    test: 'node -e "process.exit(0)"',
  });
  const res = runNode(GATE_SCRIPT, ['--mode', 'check', '--json'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.gitOk, false);
  assert.equal(typeof data.gitWarning, 'string');
  assert.ok(data.gitWarning.length > 0);
});

test('loop-gate rejects invalid --mode, missing flag values, and unknown flags with exit 1', (t) => {
  const dir = makeTempDir(t);

  const invalidMode = runNode(GATE_SCRIPT, ['--mode', 'bogus'], { cwd: dir });
  assert.equal(invalidMode.status, 1);
  assert.match(invalidMode.stderr, /invalid --mode/i);

  const missingMode = runNode(GATE_SCRIPT, ['--mode'], { cwd: dir });
  assert.equal(missingMode.status, 1);
  assert.match(missingMode.stderr, /missing value for --mode/i);

  const missingConfig = runNode(GATE_SCRIPT, ['--config'], { cwd: dir });
  assert.equal(missingConfig.status, 1);
  assert.match(missingConfig.stderr, /missing value for --config/i);

  const unknownFlag = runNode(GATE_SCRIPT, ['--nope'], { cwd: dir });
  assert.equal(unknownFlag.status, 1);
  assert.match(unknownFlag.stderr, /unknown flag/i);
});

test('loop-gate preserves failing test and build output in --json', (t) => {
  const dir = makeTempDir(t);
  writeConfig(dir, {
    test: 'node -e "console.log(\'TEST_OUT_MARKER\'); console.error(\'TEST_ERR_MARKER\'); process.exit(1)"',
  });
  const testFail = runNode(GATE_SCRIPT, ['--mode', 'baseline', '--json'], { cwd: dir });
  assert.equal(testFail.status, 1);
  const testJson = JSON.parse(testFail.stdout);
  assert.equal(testJson.ok, false);
  assert.equal(testJson.failureClass, 'test');
  assert.match(testJson.test.output, /TEST_OUT_MARKER/);
  assert.match(testJson.test.output, /TEST_ERR_MARKER/);
  assert.match(testJson.test.stdout, /TEST_OUT_MARKER/);
  assert.match(testJson.test.stderr, /TEST_ERR_MARKER/);

  writeConfig(dir, {
    test: 'node -e "process.exit(0)"',
    build: 'node -e "console.log(\'BUILD_OUT_MARKER\'); console.error(\'BUILD_ERR_MARKER\'); process.exit(1)"',
  });
  const buildFail = runNode(GATE_SCRIPT, ['--mode', 'baseline', '--json'], { cwd: dir });
  assert.equal(buildFail.status, 1);
  const buildJson = JSON.parse(buildFail.stdout);
  assert.equal(buildJson.ok, false);
  assert.equal(buildJson.failureClass, 'build');
  assert.match(buildJson.build.output, /BUILD_OUT_MARKER/);
  assert.match(buildJson.build.output, /BUILD_ERR_MARKER/);
});

test('scripts/sync-plugin.mjs --check exits 0', () => {
  const res = runNode(SYNC_SCRIPT, ['--check']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
});

test('scripts/validate.mjs exits 0', () => {
  const res = runNode(VALIDATE_SCRIPT);
  assert.equal(res.status, 0, res.stderr + res.stdout);
});
