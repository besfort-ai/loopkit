import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const path = (name) => fileURLToPath(new URL(name, import.meta.url));
let copies = 0;

// A mailbox, and a clock for the repeats that only the test moves. "at" stays the real time.
async function setup(t, pollSeconds = 60) {
  const mail = mkdtempSync(join(tmpdir(), 'beat-'));
  t.after(() => rmSync(mail, { recursive: true, force: true }));
  execFileSync(process.execPath, [path('../scripts/loop-mail.mjs'), 'init', '--root', mail, '--agents', 'lead,app', '--task-from', 'lead']);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  // A copy of its own, because the timer of an earlier test belongs to a clock that is gone.
  const { beat } = await import(`../scripts/lib/beat.mjs?copy=${copies += 1}`);
  const config = { mail, agent: 'app', pollSeconds };
  return { beat, mail, config, shown: () => JSON.parse(readFileSync(join(mail, 'status', 'app.json'), 'utf8')) };
}
const what = ({ state, note }) => ({ state, note });

test('the last sign of life is repeated with a new time, whatever pollSeconds says at least once a minute', async (t) => {
  for (const pollSeconds of [60, 3600]) {
    const s = await setup(t, pollSeconds);
    s.beat(s.config, 'working', 'Add  a file');
    for (let i = 0; i < 3; i += 1) {
      const before = s.shown();
      t.mock.timers.tick(59_000);
      assert.deepEqual(what(s.shown()), { state: 'working', note: 'Add a file' });
      assert.ok(s.shown().at > before.at);
    }
    t.mock.reset();
  }
});

test('a smaller pollSeconds repeats it sooner, but never without a pause', async (t) => {
  const s = await setup(t, 5);
  s.beat(s.config, 'working');
  const { at } = s.shown();
  t.mock.timers.tick(4_999);
  assert.equal(s.shown().at, at);
  t.mock.timers.tick(1);
  assert.ok(s.shown().at > at);
  s.beat({ ...s.config, pollSeconds: 0 }, 'working');
  const last = s.shown().at;
  t.mock.timers.tick(999);
  assert.equal(s.shown().at, last);
});

test('a newer state directly before the next repeat stays', async (t) => {
  const s = await setup(t, 5);
  s.beat(s.config, 'working', 'Add a file');
  t.mock.timers.tick(4_999);
  s.beat(s.config, 'idle');
  const { at } = s.shown();
  t.mock.timers.tick(1);
  assert.equal(s.shown().at, at, 'the repeat of the old state is off');
  t.mock.timers.tick(4_999);
  assert.deepEqual(what(s.shown()), { state: 'idle', note: '' });
  assert.ok(s.shown().at > at);
});

test('a repeat that fails stops nothing, is logged once and tried again', async (t) => {
  const s = await setup(t, 5);
  s.beat(s.config, 'working', 'Add a file');
  const { at } = s.shown();
  renameSync(join(s.mail, 'mail.json'), join(s.mail, 'gone'));
  t.mock.timers.tick(5_000);
  t.mock.timers.tick(5_000);
  assert.equal(s.shown().at, at);
  assert.equal(console.error.mock.callCount(), 1);
  renameSync(join(s.mail, 'gone'), join(s.mail, 'mail.json'));
  t.mock.timers.tick(5_000);
  assert.ok(s.shown().at > at);
});

test('the repeat does not keep a program alive', async (t) => {
  const s = await setup(t);
  const code = `import { beat } from ${JSON.stringify(new URL('../scripts/lib/beat.mjs', import.meta.url).href)}; beat(${JSON.stringify(s.config)}, 'working');`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(s.shown().state, 'working');
});
