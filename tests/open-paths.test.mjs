import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OUTBOX_DEFAULTS, forThread, isProtected } from '../scripts/lib/outbox.mjs';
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
  writeFileSync(marker, '', { mode: 0o644 });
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
