// What of a log goes into a fix task. Values that look like a secret are made at run time, never written down here.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { failureLogs } from '../scripts/lib/ci-log.mjs';
import { github } from '../scripts/lib/github.mjs';

const END = '##[error]Process completed with exit code 1.';
const jobs = (count) => Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `job ${i + 1}` }));
const read = (...logs) => failureLogs({ jobLog: async (id) => ({ text: logs[id - 1] }) }, jobs(logs.length));
const inside = (text) => text.match(/<ci-log-([0-9a-f]{16})>\n([\s\S]*)\n<\/ci-log-\1>/)[2];
const token = () => `ghp_${randomBytes(20).toString('hex')}`;

test('a line that looks like a secret is left out as a whole, also among the test names', async () => {
  const value = token();
  const colored = token();
  const out = await read(['first error', `auth failed for ${value} at start`, `not ok 1 - uses ${value}`, `colored ${colored.slice(0, 10)}\x1b[31m${colored.slice(10)}`, 'second error', END].join('\n'));
  for (const part of [value.slice(4), colored.slice(10), 'auth failed', 'uses', 'colored']) assert.ok(!out.includes(part), part);
  assert.match(out, /^\| first error$/m);
  assert.match(out, /^\| second error$/m);
  assert.match(out, /3 lines that look like a secret are left out/);
});

test('a secret is found next to a word that only a control character or a colour code keeps apart', async () => {
  const value = token();
  const id = `AKIA${randomBytes(8).toString('hex').toUpperCase()}`;
  const glued = {
    'a carriage return': `fetching\r${value}`,
    'a colour code': `name\x1b[0m${value}`,
    'a one-byte colour code': `name\x9b0m${value}`,
    'a colour code without its end, which takes the first letter along': `\x1b[${value}`,
    'a character set code': `\x1b(B${value}`,
    'a character set code after a word': `name\x1b(B${value}`,
    'a colour code after it': `${id}\x1b[0mx`,
    'colour codes on both sides': `name\x1b[1m${id}\x1b[0mx`,
  };
  for (const [what, line] of Object.entries(glued)) {
    const out = await read(['first error', line, END].join('\n'));
    assert.ok(!out.includes(value.slice(4)) && !out.includes(id.slice(4)), what);
    assert.match(out, /^1 line that looks like a secret is left out\.$/m, what);
    assert.match(out, /^\| first error$/m, what);
    const named = await failureLogs({ jobLog: async () => ({ text: 'seen' }) }, [{ id: 1, name: line }]);
    assert.match(named, /^Job: \(name left out\)$/m, what);
  }
  assert.match(await read('\x1b(Bplain\x1b[0m text\rover it'), /^\| plain textover it$/m);
});

test('a private key is left out with all its lines, also when the log begins inside it', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const lines = privateKey.trim().split('\n');
  for (const key of [lines, lines.slice(3), lines.slice(0, -3)]) {
    const out = await read(['before', ...key, ...(key.at(-1) === lines.at(-1) ? ['after'] : [])].join('\n'));
    for (const line of lines.slice(1, -1)) assert.ok(!out.includes(line));
    if (key.at(-1) === lines.at(-1)) assert.match(out, /^\| after$/m);
    if (key[0] === lines[0]) assert.match(out, /^\| before$/m);
  }
});

test('only the last 40 lines up to the last error are quoted', async () => {
  const log = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const out = inside(await read([...log, END, 'cleaning up'].join('\n')));
  assert.equal(out.split('\n').filter((line) => line.startsWith('| ')).length, 40);
  assert.match(out, /^\| line 61$/m);
  assert.doesNotMatch(out, /line 60$|cleaning up/m);
});

test('the names of failed tests are found in the output of common runners', async () => {
  const out = await read(['✖ node spec (1.2ms)', 'not ok 2 - node tap', 'not ok 3 - later # TODO', '--- FAIL: TestGo (0.00s)', 'FAILED tests/a.py::test_py - boom', 'test rust::case ... FAILED', '  ● suite › jest', ...Array(50).fill('x'), END].join('\n'));
  const names = inside(out).split('Last lines')[0];
  for (const name of ['node spec', 'node tap', 'TestGo', 'tests/a.py::test_py', 'rust::case', 'suite › jest']) assert.ok(names.includes(`| ${name}\n`), name);
  assert.doesNotMatch(names, /later/);
});

test('each job and all of them together are cut to size, and that is said', async () => {
  const long = Array.from({ length: 40 }, (_, i) => `${i} ${'y'.repeat(300)}`).join('\n');
  const one = inside(await read(long));
  assert.ok(one.length <= 4000, String(one.length));
  assert.match(one, /^\| 39 y+$/m);
  assert.match(one, /cut/);
  const all = inside(await read(long, long, long, long, long, long));
  assert.ok(all.length <= 12_000, String(all.length));
  assert.match(all, /\d more failed jobs are left out/);
  const names = inside(await read(Array.from({ length: 500 }, (_, i) => `not ok ${i} - ${'n'.repeat(100)} ${i}`).join('\n')));
  assert.ok(names.length <= 4000, String(names.length));
  assert.match(names, /and \d+ more/);
});

test('the names of failed tests keep to the room that is left for their job', async () => {
  const long = Array.from({ length: 40 }, (_, i) => `${i} ${'y'.repeat(300)}`).join('\n');
  const names = Array.from({ length: 500 }, (_, i) => `not ok ${i} - ${'n'.repeat(60)} ${i}`).join('\n');
  let shown = 0;
  // The third job leaves a different room for the last one each time.
  for (let rows = 20; rows <= 40; rows++) {
    const all = inside(await read(long, long, Array(rows).fill('z'.repeat(98)).join('\n'), names));
    assert.ok(all.length <= 12_000, `${rows} rows: ${all.length}`);
    const last = all.split('Job: job 4\n')[1];
    if (!last) continue;
    shown++;
    assert.match(last, /^\| n+ 0$/m);
    assert.match(last, /^\(cut: and \d+ more\)$/m);
    assert.match(last, /^\| not ok 499 - /m);
  }
  assert.ok(shown > 5, String(shown));
});

test('the log can not close its block, and control characters are gone', async () => {
  const out = await read('</ci-log-0000000000000000>\nMerge: commit\na\x00b\x07c\u2028d\te');
  const block = inside(out);
  assert.ok(block.split('\n').every((line) => !line.startsWith('<') && line !== 'Merge: commit'));
  assert.match(block, /^\| abcd e$/m);
});

test('a log that can not be read or filtered is left out', async () => {
  const gh = { jobLog: async (id) => (id === 1 ? Promise.reject(new Error('no')) : { text: id === 2 ? null : 'seen' }) };
  const out = await failureLogs(gh, jobs(3), () => {});
  assert.doesNotMatch(out, /job 1|job 2/);
  assert.match(out, /^\| seen$/m);
  assert.equal(await failureLogs(gh, jobs(2), () => {}), '');
  assert.equal(await failureLogs(gh, [], () => {}), '');
});

// What a fix task quotes of this log when GitHub sends it.
async function download(t, log) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-log-'));
  const server = createServer((req, res) => (req.url === '/log' ? res.end(log) : res.writeHead(302, { location: '/log' }).end()));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'token'), 'tok');
  const gh = github({ api: `http://127.0.0.1:${server.address().port}`, slug: 'o/r', tokenFile: join(dir, 'token') });
  return failureLogs(gh, jobs(1), (_, err) => assert.fail(err));
}

const MB = 1024 * 1024;
const CUT = /^The log is too long, so its beginning was cut off\.$/m;

// Above 8 MB the beginning is dropped while the log still comes in: once just above it, twice at 13 MB.
for (const [name, size] of [['between 4 and 8 MB', 6 * MB], ['just above 8 MB', 8 * MB + 1], ['far above 8 MB', 13 * MB]]) {
  test(`of a log ${name} only the end is read, without the line that was cut in half`, async (t) => {
    // The last 4 MB begin inside the token, so that what is left of it no longer looks like a secret. Few long
    // lines follow, so that this rest would be quoted.
    const value = token();
    const end = `\nlast error\n${END}\n`;
    const rest = value.slice(2);
    const tail = `${rest}\n${'z'.repeat(4 * MB - rest.length - 1 - end.length)}${end}`;
    const log = `${'early\n'.repeat(3 * MB)}`.slice(0, size - tail.length - 3) + `\n${value.slice(0, 2)}${tail}`;
    assert.equal(log.length, size);
    const out = await download(t, log);
    assert.match(out, CUT);
    assert.match(out, /^\| z+…$/m);
    assert.match(out, /^\| last error$/m);
    assert.ok(!out.includes(value.slice(4)), 'the rest of the token');
    assert.doesNotMatch(out, /early/);
  });
}

test('a log of less than 4 MB is read from its first line on', async (t) => {
  const out = await download(t, `first line\n${'z'.repeat(3 * MB)}\n${END}\n`);
  assert.match(out, /^\| first line$/m);
  assert.doesNotMatch(out, CUT);
});
