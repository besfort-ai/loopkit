import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_FAILURE_TEXT, failureText } from '../scripts/lib/check-output.mjs';

const noise = (name, count = 400) => Array.from({ length: count }, (_, i) => `✔ ${name} case ${i} handles the error: fine`).join('\n');
const excerpt = (output) => failureText('npm test', 'exit 1', output);

const forms = {
  'a failed Go test': '--- FAIL: TestSum (0.00s)\n    sum_test.go:9: got 3',
  'a Go panic': 'panic: runtime error: index out of range',
  'a Go compiler message': './sum.go:12:3: undefined: total',
  'a TAP failure of Node': 'not ok 7 - adds the numbers',
  'a spec failure of Node': '  ✖ adds the numbers (1.2ms)',
  'a TypeScript error': "src/a.ts(3,7): error TS2322: Type 'string' is not assignable",
  'a compiler error': 'main.c:4:2: error: expected ;',
  'a Rust error': 'error[E0308]: mismatched types',
  'a JavaScript error': 'TypeError: x is not a function',
  'a Python traceback': 'Traceback (most recent call last):\n  File "a.py", line 2\nValueError: bad',
};

for (const [name, error] of Object.entries(forms)) {
  test(`${name} far above the end is in the text, with the lines around it and the end`, () => {
    const text = excerpt(`${noise('before')}\nthe line above\n${error}\nthe line below\n${noise('after')}\nthe very end`);
    assert.ok(text.startsWith('npm test: exit 1\n'), text.slice(0, 80));
    assert.ok(text.includes(`the line above\n${error}\nthe line below`), text.slice(0, 600));
    assert.ok(text.endsWith('the very end'));
    assert.match(text, /\[\d+ characters left out\]/);
    assert.ok(text.length <= MAX_FAILURE_TEXT, `${text.length}`);
  });
}

test('the first of several errors is the one shown', () => {
  const text = excerpt(`${noise('a')}\nnot ok 1 - first\n${noise('b')}\nnot ok 2 - second\n${noise('c')}`);
  assert.match(text, /not ok 1 - first/);
  assert.doesNotMatch(text, /not ok 2 - second/);
});

test('short output is kept whole', () => {
  assert.equal(excerpt('one\nerror: two\n'), 'npm test: exit 1\none\nerror: two');
});

test('without any error word the beginning and the end are kept', () => {
  const text = excerpt(`the very start\n${'quiet line\n'.repeat(3000)}the very end`);
  assert.match(text, /^npm test: exit 1\nthe very start\n/);
  assert.ok(text.endsWith('the very end'));
  assert.match(text, /\[\d+ characters left out\]/);
  assert.ok(text.length <= MAX_FAILURE_TEXT);
});

test('a very long single line is cut around its error', () => {
  const text = excerpt(`${'a'.repeat(300_000)} error: in the middle ${'b'.repeat(300_000)}the very end`);
  assert.match(text, /error: in the middle/);
  assert.ok(text.endsWith('the very end'));
  assert.ok(text.length <= MAX_FAILURE_TEXT);
});

test('a very long command does not break the limit', () => {
  assert.ok(failureText('x'.repeat(20_000), 'exit 1', 'y'.repeat(20_000)).length <= MAX_FAILURE_TEXT);
});

test('a full disk is named in the first line, wherever it stands', () => {
  const text = excerpt(`${noise('a')}\nerror: first\n${noise('b')}\nwrite: no space left on device\n${noise('c')}`);
  assert.match(text.split('\n')[0], /No space left on device/);
  assert.match(text.split('\n')[0], /npm test: exit 1/);
});
