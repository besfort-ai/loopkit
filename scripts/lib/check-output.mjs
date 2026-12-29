// What is said about a failed check: the first lines that look like an error, and the end of the output.
export const MAX_FAILURE_TEXT = 8000;
const END = 3000;
// Lines, and at most this many characters, that are kept before the first error.
const LINES_BEFORE = 5;
const MAX_BEFORE = 1000;
const MAX_COMMAND = 300;

// The pieces are searched in the whole output at once. None of them may start with an open-ended repeat, because
// that takes very long on a huge line.
const ERROR = new RegExp(
  [
    // Go
    /^[ \t]*--- FAIL\b/,
    /^panic:/,
    /^fatal error:/,
    /\.go:\d+:\d+:/,
    // Node's test runner
    /^[ \t]*not ok\b/,
    /^[ \t]*✖/,
    // TypeScript, compilers and most other tools: "error:", "TypeError:", "error[E0308]:", "error TS2322:"
    /[Ee]rror(?: ?\[\w+\])?:/,
    /\berror [A-Z]+\d+:/,
    /^[ \t]*ERROR\b/,
    // Python
    /Traceback \(most recent call last\)/,
    /^={3,} (?:FAILURES|ERRORS) ={3,}/,
  ]
    .map((part) => part.source)
    .join('|'),
  'gm',
);
// A test that passed can have any word in its name.
const PASSED = /^[ \t]*(?:✔|ok \d|--- PASS)/;

const lineStart = (text, at) => (at > 0 ? text.lastIndexOf('\n', at - 1) + 1 : 0);

function firstError(text) {
  for (const match of text.matchAll(ERROR)) {
    const start = lineStart(text, match.index);
    if (!PASSED.test(text.slice(start, start + 40))) return match.index;
  }
  return -1;
}

// The parts of a long output that are shown, with the number of characters that are left out between them.
function excerpt(text, room) {
  if (text.length <= room) return text;
  // Room for the two lines that say what is left out.
  const first = room - END - 100;
  const error = firstError(text);
  let from = 0;
  if (error >= 0) {
    from = lineStart(text, error);
    for (let i = 0; i < LINES_BEFORE; i++) from = lineStart(text, from - 1);
    from = Math.max(from, error - MAX_BEFORE);
  }
  const gap = (characters) => (characters > 0 ? `\n[${characters} characters left out]\n` : '');
  const end = text.length - END;
  // The error is close to the end, so one piece holds both.
  if (from + first >= end) {
    from = Math.min(from, text.length - first - END);
    return `${gap(from)}${text.slice(from)}`.trimStart();
  }
  return `${gap(from)}${text.slice(from, from + first)}${gap(end - from - first)}${text.slice(end)}`.trimStart();
}

// At most MAX_FAILURE_TEXT characters.
export function failureText(command, why, output) {
  const full = /no space left on device/i.test(output) ? 'No space left on device. ' : '';
  const name = command.length > MAX_COMMAND ? `${command.slice(0, MAX_COMMAND)}…` : command;
  const head = `${full}${name}: ${why}\n`;
  return `${head}${excerpt(output.trim(), MAX_FAILURE_TEXT - head.length)}`;
}
