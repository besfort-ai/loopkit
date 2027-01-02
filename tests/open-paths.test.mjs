import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OUTBOX_DEFAULTS, collect, forThread, isProtected } from '../scripts/lib/outbox.mjs';
import { loadConfig } from '../scripts/lib/proc.mjs';

const THREAD = '20260101T000000000Z-0123abcd';
const OTHER = '20260101T000000000Z-0123abce';

// Windows has no owners and modes of this kind, so nothing opens there.
test('only a named thread may change workflows, and nothing else', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-open-'));
  const settings = join(root, 'publish.json');
  writeFileSync(settings, '{"settingsOwner": 12345}');
  const config = loadConfig(settings, { defaults: OUTBOX_DEFAULTS, required: [], paths: ['openDir'] });
  assert.notEqual(config.settingsOwner, 12345);

  const workflow = '.github/workflows/ci.yml';
  const isClosed = (thread, file = workflow) => isProtected(forThread(config, thread), file);
  assert.equal(isClosed(THREAD), true);

  mkdirSync(config.openDir, { mode: 0o755 });
  const marker = join(config.openDir, THREAD);
  writeFileSync(marker, '4321\n', { mode: 0o644 });
  // The publisher opens only for the user the file names.
  const closedFor = (writer) => isProtected(forThread(config, THREAD, writer), workflow);
  assert.equal(closedFor(4321), false);
  assert.equal(closedFor(4322), true);
  assert.equal(closedFor(null), true);
  // Only what the file names, out of what the settings allow.
  const wider = { ...config, protectedPaths: [...config.protectedPaths, 'decisions'], openPaths: ['.github/workflows', 'decisions'] };
  writeFileSync(marker, '4321\ndecisions\nAGENTS.md\n');
  assert.equal(isProtected(forThread(wider, THREAD, 4321), 'decisions/0001-a.md'), false);
  assert.equal(isProtected(forThread(wider, THREAD, 4321), workflow), true);
  assert.equal(isProtected(forThread(wider, THREAD, 4321), 'AGENTS.md'), true);
  writeFileSync(marker, '4321\n');
  assert.equal(isClosed(THREAD), false);
  assert.equal(isClosed(OTHER), true);
  for (const file of ['.github/dependabot.yml', '.github/workflows/CLAUDE.md', 'AGENTS.md', 'sub/.github/workflows/ci.yml']) {
    assert.equal(isClosed(THREAD, file), true, file);
  }

  chmodSync(marker, 0o666);
  assert.equal(isClosed(THREAD), true);
  symlinkSync(settings, join(config.openDir, OTHER));
  assert.equal(isClosed(OTHER), true);
  chmodSync(marker, 0o644);
  chmodSync(config.openDir, 0o777);
  assert.equal(isClosed(THREAD), true);
});

test('the writer of a note is known only when nobody else can change its files', { skip: process.platform === 'win32' }, () => {
  const outbox = mkdtempSync(join(tmpdir(), 'loop-outbox-'));
  const note = { id: THREAD, thread: THREAD, title: 'T', publicText: 'P' };
  writeFileSync(join(outbox, `${THREAD}.json`), JSON.stringify(note), { mode: 0o640 });
  writeFileSync(join(outbox, `${THREAD}.bundle`), 'x');
  chmodSync(join(outbox, `${THREAD}.bundle`), 0o640);
  const read = () => collect({ ...OUTBOX_DEFAULTS, outbox }, `${THREAD}.json`, join(outbox, 'copy')).writer;
  assert.equal(read(), process.getuid());
  chmodSync(join(outbox, `${THREAD}.bundle`), 0o660);
  assert.equal(read(), null);
});
