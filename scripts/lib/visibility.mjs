// Whether the repository is public or private. Only the publisher can ask GitHub. It leaves the answer in
// visibilityFile, where the builder and the reviewer read it without a token of their own.
import { writeAtomic } from './files.mjs';
import { readRegular } from './outbox.mjs';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FILE = 256 * 1024;

// Anything but a clear and fresh "private" means public, so an error never makes a repository private.
// "again" holds the digests of changes that need a new review, because the repository became public after theirs.
// "problem" says why there was nothing to read.
export function readVisibility({ visibilityFile }) {
  if (!visibilityFile) return { private: false, again: [], problem: '' };
  try {
    const answer = JSON.parse(readRegular(visibilityFile, MAX_FILE));
    // A time in the future would never run out.
    const fresh = Math.abs(Date.now() - Date.parse(answer.at)) <= MAX_AGE_MS;
    return {
      private: answer.private === true && fresh,
      again: Array.isArray(answer.again) ? answer.again : [],
      problem: fresh ? '' : `the answer in ${visibilityFile} is older than a day or has no valid time, so the repository counts as public`,
    };
  } catch (err) {
    return { private: false, again: [], problem: `${visibilityFile} can't be read, so the repository counts as public: ${err.message}` };
  }
}

// Throws when GitHub gives no answer. An answer without a clear "private" counts as public.
export async function askVisibility(gh) {
  const repo = await gh.rest('GET', '');
  return repo?.private === true;
}

export function writeVisibility({ visibilityFile }, isPrivate, again) {
  writeAtomic(visibilityFile, JSON.stringify({ private: isPrivate, at: new Date().toISOString(), again }) + '\n');
}
