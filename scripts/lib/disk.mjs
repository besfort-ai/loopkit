// Is there room to work? A full disk fails a check although the work is fine. This only looks, it deletes nothing.
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { cleanEnv } from './proc.mjs';

const GB = 1024 ** 3;

// A folder that is not there yet will be made on the file system of the nearest one that is.
function freeGb(path) {
  try {
    const { bavail, bsize } = statfsSync(path);
    return (bavail * bsize) / GB;
  } catch (err) {
    if (err.code !== 'ENOENT' || dirname(path) === path) throw err;
    return freeGb(dirname(path));
  }
}

// Also for an error of loop-mail, of which only the message arrives.
export const isDiskFull = (err) => /\bENOSPC\b/.test(err.message);

// For a write that can be repeated later: returns false when there was no room for it.
export function wrote(write) {
  try {
    write();
    return true;
  } catch (err) {
    if (!isDiskFull(err)) throw err;
    console.error(`${new Date().toISOString()} could not write, will try again: ${err.message}`);
    return false;
  }
}

// Returns which folder has less than minFreeGb free and how much that is, or '' when all have enough.
export function lowDisk({ minFreeGb, work, repo, outbox }) {
  if (!minFreeGb) return '';
  // The temporary folder as the checks get it.
  const folders = { work, repo, outbox, 'the temporary folder': cleanEnv().TMPDIR ?? '/tmp' };
  for (const [name, path] of Object.entries(folders)) {
    const free = freeGb(path);
    // Rounded down, so that it never reads as if there were enough.
    if (free < minFreeGb) return `Only ${(Math.floor(free * 100) / 100).toFixed(2)} GB free for ${name} (${path}), minFreeGb is ${minFreeGb}`;
  }
  return '';
}
