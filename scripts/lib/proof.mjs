// Proof from a real browser for a change to the user interface. The checks of loop-run write it into the folder
// in LOOP_PROOF_DIR: screenshots as PNG files, and report.json with the lists "consoleErrors" and
// "failedRequests". loop-review and loop-publish look at it again, because the builder can change its outbox.
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { hasSecret } from './files.mjs';
import { pngWidth, rebuildPng } from './png.mjs';

const WIDTHS = { desktop: 1440, mobile: 390 };
// The name goes into a path, a git tree and a link.
const NAME = /^[a-z0-9][a-z0-9_-]{0,60}\.png$/;
const MAX_SHOTS = 12;
const MAX_SHOT = 5 * 1024 * 1024;
// Chromium makes no higher ones.
const MAX_HEIGHT = 16384;
const REPORT = 'report.json';
const LISTS = { consoleErrors: 'errors in the console', failedRequests: 'responses with status 400 or above' };
const digest = (data) => createHash('sha256').update(data).digest('hex');
const quote = (list) => list.slice(0, 10).map((one) => String(JSON.stringify(one)).slice(0, 300)).join(', ');

// Never follows a link, which could point at a file that must not leave this machine.
function read(path, max) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) throw new Error('not a file of a sane size');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Without data when the file can't be taken, so that it doesn't count. The data is never the file itself, only a
// new one with the same pixels, because nobody sees what else the file holds.
function shot(path, name, isMeant = () => true) {
  try {
    const file = read(path, MAX_SHOT);
    const data = isMeant(file) && rebuildPng(file, Object.values(WIDTHS), MAX_HEIGHT);
    return data && data.length <= MAX_SHOT ? { name, data } : { name };
  } catch {
    return { name };
  }
}

// Why these can't be the names of the screenshots, or an empty string. Nothing is left out without a word.
function namesProblem(names) {
  const odd = names.filter((name) => typeof name !== 'string' || !NAME.test(name));
  if (odd.length) return `its proof from a browser holds files with names that don't fit: ${quote(odd)}. Next to ${REPORT} there can only be screenshots with names in lower case such as settings-mobile.png`;
  if (new Set(names).size < names.length) return 'its proof from a browser names a screenshot more than once';
  return names.length > MAX_SHOTS ? `its proof from a browser holds ${names.length} screenshots, and there can be ${MAX_SHOTS}` : '';
}

function findProblem(proof) {
  if (!proof) return 'it changes the user interface and comes with no proof from a browser';
  for (const [key, what] of Object.entries(LISTS)) {
    const list = proof[key];
    if (!Array.isArray(list)) return `its proof from a browser has no list "${key}"`;
    if (list.length) return `the browser saw ${what}: ${quote(list)}`;
  }
  if (proof.refused) return proof.refused;
  const bad = proof.shots.find(({ data }) => !data);
  if (bad) return `${bad.name} is not a screenshot that counts: a whole PNG file of at most 5 MB, ${Object.values(WIDTHS).join(' or ')} pixels wide and at most ${MAX_HEIGHT} high, with 8 bits for each of red, green and blue and without transparency. Or it changed on the way`;
  const widths = proof.shots.map(({ data }) => pngWidth(data));
  const missing = Object.entries(WIDTHS).find(([, width]) => !widths.includes(width));
  return missing ? `there is no ${missing[0]} screenshot (${missing[1]} pixels wide)` : '';
}

// Why this proof doesn't count, or an empty string.
export function proofProblem(proof) {
  const problem = findProblem(proof);
  return hasSecret(problem) ? 'its proof from a browser looks like it holds a secret' : problem;
}

// The names go out with the screenshots, so they are searched like the rest of the change.
export const shotNames = (proof) => (proof?.shots ?? []).map(({ name }) => name).join('\n');

// What the checks left in their folder, or null when they left no report.
export function readProof(dir) {
  if (!existsSync(join(dir, REPORT))) return null;
  let report;
  try {
    report = JSON.parse(read(join(dir, REPORT), 256 * 1024));
  } catch {
    report = {};
  }
  const names = readdirSync(dir).filter((name) => name !== REPORT).sort();
  const refused = namesProblem(names);
  return { consoleErrors: report?.consoleErrors, failedRequests: report?.failedRequests, refused, shots: refused ? [] : names.map((name) => shot(join(dir, name), name)) };
}

// What the note says about a proof that counts. The screenshots lie next to it as "<id>.<name>".
export const proofNote = ({ shots }) => ({ consoleErrors: [], failedRequests: [], shots: shots.map(({ name, data }) => ({ name, sha256: digest(data) })) });

// Reads the proof that a note names. A screenshot that is not the named one has no data.
export function collectProof(outbox, id, claimed) {
  if (!Array.isArray(claimed?.shots)) return undefined;
  const refused = namesProblem(claimed.shots.map((one) => one?.name));
  const shots = refused ? [] : claimed.shots.map(({ name, sha256 }) => shot(join(outbox, `${id}.${name}`), name, (file) => digest(file) === sha256));
  return { consoleErrors: claimed.consoleErrors, failedRequests: claimed.failedRequests, refused, shots };
}
