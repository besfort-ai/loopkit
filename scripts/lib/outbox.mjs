// Takes finished work out of the outbox of loop-run. The builder can change its outbox at any time,
// so the reviewer and the publisher each work on their own copy and compare its digest.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { ID, hasSecret } from './files.mjs';
import { DIFF, baseRef, findForbidden, git, mustGit, mustNetworkGit, oneLine } from './proc.mjs';
import { collectProof, proofProblem, shotNames } from './proof.mjs';

const MAX_NOTE = 64 * 1024;
export const MAX_BUNDLE =50 * 1024 * 1024;

export const OUTBOX_DEFAULTS = {
  base: 'main',
  forbidden: [],
  // These names count in every folder.
  protectedPaths: ['.github', '.claude', 'AGENTS.md', 'CLAUDE.md'],
  // A file in "openDir" that is named after a thread lets that thread change "openPaths", protected or not.
  openDir: 'opened',
  openPaths: ['.github/workflows', 'decisions', 'memory', 'plan', 'legal'],
  testPattern: '(^|/)(tests?|testdata)/|_test\\.|\\.test\\.',
  // Names or patterns of the files of the user interface. A change to one needs proof from a browser.
  uiPaths: [],
};

// Never follows a link, which could point at a file only this program may read. "seen" gets the file's facts.
export function readRegular(path, max, seen) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) throw new Error(`${path} is not a file of a sane size`);
    seen?.push(stat);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Returns the note, the digest of note and bundle together, and the path of the copied bundle.
export function collect(config, file, dir) {
  const stats = [];
  const raw = readRegular(join(config.outbox, file), MAX_NOTE, stats);
  let note;
  try {
    note = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not JSON`);
  }
  const has = (text) => typeof text === 'string' && text.trim();
  // A note with only a "summary" is from before there were two texts. It has no public text, so it goes back.
  const texts = has(note?.title) && (typeof note.publicText === 'string' || has(note.summary));
  if (!texts || !ID.test(note.id) || !ID.test(note.thread) || file !== `${note.id}.json`) throw new Error(`${file} is invalid`);
  const string = (text) => (typeof text === 'string' ? text.trim() : '');
  // Without the field the note is from before it existed. That stays undefined, so that the reviewer can be told.
  const forPerson = note.forPerson === undefined ? undefined : string(note.forPerson);
  const checkSummary = string(note.checkSummary).slice(0, 2000);
  const data = readRegular(join(config.outbox, `${note.id}.bundle`), MAX_BUNDLE, stats);
  // The user who wrote both files, when nobody else could have changed them. Null opens no protected path.
  const writer = stats.every((stat) => stat.uid === stats[0].uid && !(stat.mode & 0o022)) ? stats[0].uid : null;
  mkdirSync(dir, { recursive: true });
  const bundle = join(dir, `${note.id}.bundle`);
  writeFileSync(bundle, data);
  return {
    note: {
      id: note.id,
      thread: note.thread,
      branch: `task/${note.thread}`,
      title: oneLine(note.title),
      publicText: string(note.publicText),
      workNotes: string(note.workNotes),
      forPerson,
      keepCommits: note.keepCommits === true,
      ...(checkSummary && { checkSummary }),
      proof: collectProof(config.outbox, note.id, note.proof),
    },
    digest: createHash('sha256').update(createHash('sha256').update(raw).digest()).update(data).digest('hex'),
    bundle,
    writer,
  };
}

// Reads which commit a bundle holds for a branch, and its pack. Git itself never opens the file: a file can
// also pose as a link to a repository, and what that holds can change after the review.
function readBundle(data, branch) {
  const end = data.indexOf('\n\n');
  const [first, ...lines] = data.subarray(0, Math.max(end, 0)).toString('latin1').split('\n');
  const tip = lines.map((line) => line.match(/^([0-9a-f]{40}|[0-9a-f]{64}) (.+)$/)).find((found) => found?.[2] === `refs/heads/${branch}`);
  return /^# v[23] git bundle$/.test(first) && tip ? { sha: tip[1], pack: data.subarray(end + 2) } : null;
}

export const fetchBase = (config) => mustNetworkGit(config, config.repo,['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${config.base}:${baseRef(config)}`]);

// Brings the commits into the program's own clone and returns the newest one, or nothing for a broken bundle.
export async function unpack(config, note, bundle) {
  await fetchBase(config);
  const work = readBundle(readFileSync(bundle), note.branch);
  if (!work) return '';
  // Strict, because broken objects can look different to each reader.
  const stored = git(config.repo, ['index-pack', '--strict', '--fix-thin', '--stdin'], {}, work.pack);
  if (!stored.ok) {
    const packs = resolve(config.repo, mustGit(config.repo, ['rev-parse', '--git-path', 'objects/pack']));
    try {
      // A full disk is not the bundle's fault. Then this fails too, and the work is tried again later.
      writeFileSync(join(packs, 'tmp_probe'), Buffer.alloc(4096));
    } finally {
      for (const file of readdirSync(packs).filter((name) => name.startsWith('tmp_'))) rmSync(join(packs, file), { force: true });
    }
    return '';
  }
  const complete = git(config.repo, ['rev-list', '--objects', '--quiet', work.sha, '--not', baseRef(config)]);
  if (!complete.ok || !git(config.repo, ['update-ref', `refs/incoming/${note.branch}`, work.sha]).ok) return '';
  return work.sha;
}

// Where the branch and main last met. With two such points a comparison can hide that a change undoes
// earlier work, so that counts as none.
export function meetingPoint(config, sha) {
  const found = git(config.repo, ['merge-base', '--all', baseRef(config), sha]);
  return found.ok && !found.out.includes('\n') ? found.out : '';
}

// A renamed file counts with its old and its new name.
export const changedFiles = (config, start, sha) => mustGit(config.repo, [...DIFF, '--name-only', '--no-renames', '-z', start, sha, '--']).split('\0').filter(Boolean);

// Whether main changed one of these files in a commit that none of the "known" commits contains.
export function mainChanged(config, files, known) {
  const range = [baseRef(config), ...known.map((commit) => `^${commit}`)];
  return files.length > 0 && mustGit(config.repo, ['--literal-pathspecs', 'rev-list', '--count', '--full-history', ...range, '--', ...files]) !== '0';
}

// Whether main changed one of these files after the review. Then a yes from before doesn't count any more:
// it could bring back what a person has taken out since.
export const isOutdated = (config, sha, { start, main }) => mainChanged(config, changedFiles(config, start, sha), [main]);

// The added and removed lines of a difference by file, without where they are.
const changes = (config, from, to) => mustGit(config.repo, [...DIFF, '--unified=0', '--no-renames', from, to, '--']).split('\n').filter((line) => !/^(@@|index )/.test(line)).join('\n');

// The added ("+") or removed ("-") lines of a difference. The lines that name a file begin with these signs too, so
// only what follows the first "@@" of each file counts.
function signedLines(diff, sign) {
  const found = new Set();
  let inFile = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) inFile = false;
    else if (line.startsWith('@@')) inFile = true;
    else if (inFile && line[0] === sign) found.add(line.slice(1).trim());
  }
  found.delete('');
  return found;
}

// Whether a commit on main since the review took out a line that the change puts in, or put back one that it takes
// out. A merge would silently undo that, for example when a change was reverted there.
function undoneOnMain(config, { start, main }, sha) {
  const own = mustGit(config.repo, [...DIFF, '--unified=0', '--no-renames', start, sha, '--']);
  const since = mustGit(config.repo, ['--literal-pathspecs', 'log', '--first-parent', '--diff-merges=first-parent', '--format=', '--patch', ...DIFF.slice(1), '--unified=0', '--no-renames', `${main}..${baseRef(config)}`, '--', ...changedFiles(config, start, sha)]);
  return [['+', '-'], ['-', '+']].some(([ours, theirs]) => {
    const wanted = signedLines(own, ours);
    return [...signedLines(since, theirs)].some((line) => wanted.has(line));
  });
}

// Merges main into a reviewed commit, on this machine only. Returns the merge and the commit of main it holds, or
// null when the builder has to look: at a conflict, or when the change would not stay line for line the one that
// was reviewed.
export function updatedCommit(config, review, sha) {
  const tip = mustGit(config.repo, ['rev-parse', '--verify', baseRef(config)]);
  const merged = git(config.repo, ['merge-tree', '--write-tree', tip, sha]);
  if (!merged.ok || meetingPoint(config, sha) !== review.start || undoneOnMain(config, review, sha)) return null;
  if (changes(config, review.start, sha) !== changes(config, tip, merged.out)) return null;
  const at = mustGit(config.repo, ['log', '-1', '--format=%cI', tip]);
  const commit = mustGit(config.repo, ['-c', 'user.useConfigOnly=true', 'commit-tree', merged.out, '-p', tip, '-p', sha, '-m', `Merge ${config.base}`], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  return { sha: commit, start: tip };
}

// Some file systems treat other spellings of a name as the same file.
const plain = (path) => `/${path.replace(/\/$/, '')}/`.normalize('NFKC').toLowerCase();
export function isProtected(config, file) {
  const name = plain(file);
  // Opening a folder lifts only the protection of that folder and of the folders around it.
  const open = (config.opened ?? []).map(plain).find((path) => name.startsWith(path));
  return config.protectedPaths.some((part) => name.includes(plain(part)) && !open?.includes(plain(part)));
}

// The settings for one thread. Only root and the owner of the settings may open paths, with a folder and a file
// that nobody else can write. The first line of the file holds the number of the user who may hand the change
// in. With "writer" it has to be that user, so that nobody else can use the opening. Each further line names
// one of "openPaths", and with none of them all of these open. Anything else opens nothing.
export function forThread(config, thread, writer) {
  const trusted = (path, isKind) => {
    try {
      const stat = lstatSync(path);
      return isKind(stat) && (stat.uid === 0 || stat.uid === config.settingsOwner) && !(stat.mode & 0o022);
    } catch {
      return false;
    }
  };
  const lines = () => readFileSync(join(config.openDir, thread), 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
  const isTheirs = () => writer === undefined || lines()[0] === String(writer);
  const isOpen = config.openDir && ID.test(thread) && trusted(config.openDir, (stat) => stat.isDirectory()) && trusted(join(config.openDir, thread), (stat) => stat.isFile()) && isTheirs();
  if (!isOpen) return config;
  const named = lines().slice(1);
  return { ...config, opened: config.openPaths.filter((path) => !named.length || named.includes(path)) };
}

// Whether one of these names or patterns fits. They count in every folder. * stands for any text within one name
// and ** for any folders. A slash or "./" in front changes nothing, so that such a name can't miss without a word.
export const cleanName = (name) => name.trim().replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
const WILD = { '**/': '(.*/)?', '**': '.*', '*': '[^/]*' };
// With "itself", a name has to fit the end of the path, so that a folder with such a name doesn't count.
export function matchesPath(names, file, { itself = false } = {}) {
  const pattern = (name) => plain(cleanName(name)).split(/(\*\*\/|\*\*|\*)/).map((part) => WILD[part] ?? RegExp.escape(part)).join('');
  return names.some((name) => new RegExp(`${pattern(name)}${itself ? '$' : ''}`, 's').test(plain(file)));
}

function checkPathList(config, key, path, example) {
  const names = config[key];
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string' && cleanName(name))) {
    throw new Error(`${key} in ${path} has to be a list of names or patterns, for example ${example}`);
  }
}

export const checkUiPaths = (config, path) => checkPathList(config, 'uiPaths', path, '["web", "*.css"]');
export const checkGeneratedPaths = (config, path) => checkPathList(config, 'generatedPaths', path, '["*_templ.go"]');

export const changesUi = (config, files) => files.some((file) => matchesPath(config.uiPaths, file));

// Why a change to the user interface lacks proof from a browser, or an empty string. Only for a change that
// inspect() has let through.
export function uiProblem(config, note, sha) {
  if (!config.uiPaths.length || !changesUi(config, changedFiles(config, meetingPoint(config, sha), sha))) return '';
  return proofProblem(note.proof);
}

export const SKIPS_TESTS =/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:/im;

// Counts added and removed lines in a unified diff (matching loop-review's limit check).
export const changedLineCount = (diff) => diff.split('\n').filter((line) => /^[+-]/.test(line)).length;

// Whether the part of a difference that is about one file is about a generated one. Each of its names has to fit.
// A name that git had to put in quotes doesn't count as fitting.
function isGenerated(config, part) {
  const end = part.indexOf('\n@@ ');
  const header = part.slice(0, end < 0 ? part.length : end).split('\n');
  const names = header
    .filter((line) => /^(---|\+\+\+) /.test(line) && line.slice(4) !== '/dev/null')
    .map((line) => /^(?:--- a|\+\+\+ b)\/([^\t]*)\t?$/.exec(line)?.[1]);
  return names.length > 0 && names.every((name) => name !== undefined && matchesPath(config.generatedPaths, name, { itself: true }));
}

// The changed lines of a difference made with DIFF, those of files in generatedPaths apart from the others.
export function countLines(config, diff) {
  const count = { byHand: 0, generated: 0 };
  // Only "\n" ends a line here. Other line ends can stand inside a line of a file and must not start a part.
  for (const part of diff.split(/(?<=\n)(?=diff --git )/)) count[isGenerated(config, part) ? 'generated' : 'byHand'] += changedLineCount(part);
  return count;
}

// The added and removed lines of a difference, without the lines that name its files. Undefined when git can't tell.
export function linesBetween(config, ...range) {
  const res = git(config.repo, [...DIFF, '--numstat', ...range, '--']);
  // "-" stands for a file that has no lines.
  const count = (line) => line.split('\t').slice(0, 2).reduce((sum, number) => sum + (Number(number) || 0), 0);
  return res.ok ? res.out.split('\n').reduce((sum, line) => sum + count(line), 0) : undefined;
}

// Returns why this change may not become public, or an empty string.
export function inspect(config, note, sha, writer) {
  if (!sha) return 'its bundle is broken';
  const start = meetingPoint(config, sha);
  if (!start) return 'its history does not start from one point of the main branch';
  const files = (filter) => mustGit(config.repo, [...DIFF, '--name-only', '--no-renames', '-z', `--diff-filter=${filter}`, start, sha, '--']).split('\0').filter(Boolean);
  const allowed = forThread(config, note.thread, writer);
  const touched = files('ACDMT').filter((file) => isProtected(allowed, file));
  if (touched.length) return `it changes protected files (${touched.join(', ')}), which only a person may do`;
  // ":<old mode> <new mode> <old id> <new id> <status>", then the path
  const entries = mustGit(config.repo, [...DIFF, '--raw', '--no-renames', '-z', start, sha, '--']).split('\0');
  const pointers = entries.filter((_, i) => i % 2 && /^:\d+ (120000|160000) /.test(entries[i - 1]));
  if (pointers.length) return `it adds links or submodules (${pointers.join(', ')}), and those lead to files the review can't see`;
  const isTest = (file) => new RegExp(config.testPattern).test(file);
  // A test may get another name in its folder, when every line of it is still there. With --numstat, that is "<added> 0 <nothing>", the old path and the new one.
  const counts = mustGit(config.repo, [...DIFF, '--numstat', '--find-renames', '-z', start, sha, '--']).split('\0');
  // The parts of a name by which a test is found, or left out: test_x.py, x_test.go, x.test.js, _x and .x.
  const place = (file) => [dirname(file), ...(basename(file).match(/^(test_|[._])|([._]test)?\.[^.]*$/g) ?? [])].join('\n');
  const moved = counts.flatMap((entry, i) => (/^\d+\t0\t$/.test(entry) && isTest(counts[i + 2]) && !counts[i + 1].includes('\ufffd') && place(counts[i + 1]) === place(counts[i + 2]) ? [counts[i + 1]] : []));
  const removed = files('D').filter((file) => isTest(file) && !moved.includes(file));
  if (removed.length) return `it removes tests (${removed.join(', ')})`;
  if (SKIPS_TESTS.test(`${note.title}\n${note.publicText}`)) return 'its text tells GitHub to skip the tests';
  const diff = mustGit(config.repo, [...DIFF, '--unified=0', start, sha, '--']);
  const shots = shotNames(note.proof);
  if (hasSecret(`${diff}\n${note.title}\n${note.publicText}\n${note.forPerson ?? ''}\n${shots}`)) return 'it contains something that looks like a secret';
  const found = findForbidden(config.forbidden, { diff, title: note.title, publicText: note.publicText, files: files('ACMT').join('\n'), shots });
  if (found) return `it contains internal notes (${found})`;
  return '';
}
