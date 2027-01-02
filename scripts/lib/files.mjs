// Small file helpers shared by the loop scripts.
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

// Message ids become file, folder and branch names, so nothing else may pass as one.
export const ID = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;

export function hasSecret(text) {
  return SECRETS.some((re) => re.test(text));
}

export function writeAtomic(path, text, { exclusive = false, mode = 0o644 } = {}) {
  // Git does not carry empty folders, so a fresh clone of the mailbox may lack some.
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', mode);
  try {
    try {
      // Not writeSync(), which may write only a part when the disk becomes full, without an error.
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // link() fails when the target exists, rename() replaces it. Both are atomic.
    if (exclusive) linkSync(tmp, path);
    else renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
