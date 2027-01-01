// What a check has to print to count as passed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseChecks, unmet } from '../scripts/lib/check-expect.mjs';

const check = (expect, atLeast) => parseChecks([{ run: 'x', expect, atLeast }])[0];
const COUNT = '^passed: (\\d+)$';

test('a plain command and an object without expect ask for nothing in the output', () => {
  for (const parsed of parseChecks(['npm test', { run: 'npm test' }])) {
    assert.equal(parsed.run, 'npm test');
    assert.equal(unmet(parsed, ''), '');
  }
});

test('the pattern has to stand in the output, on any line', () => {
  assert.equal(unmet(check('^ok\\b'), 'one\nok 2\nthree'), '');
  assert.match(unmet(check('^ok\\b'), 'not ok\n'), /nothing in the output matches "\^ok\\b"/);
});

test('atLeast is compared with the first group of the last match', () => {
  assert.equal(unmet(check(COUNT, 200), 'passed: 200'), '');
  assert.match(unmet(check(COUNT, 200), 'passed: 0'), /found 0, expected at least 200/);
  assert.equal(unmet(check(COUNT, 2), 'passed: 0\npassed: 5'), '');
  assert.match(unmet(check(COUNT, 2), 'passed: 5\npassed: 0'), /found 0, expected at least 2/);
});

test('a first group without a number fails', () => {
  assert.match(unmet(check('^passed: (.*)$', 1), 'passed: many'), /no number/);
  assert.match(unmet(check('^passed: (.*)$', 0), 'passed: '), /no number/);
  assert.match(unmet(check('^passed(: \\d+)?$', 0), 'passed'), /no number/);
});

test('a pattern that takes too long on the output is given up', () => {
  // Harmless on a short line. On a long one without "passed" the work grows with the fourth power of its length.
  const slow = check('.*,.*,.*passed');
  assert.equal(unmet(slow, '1 failed, 2 skipped, 3 passed'), '');
  const started = Date.now();
  assert.match(unmet(slow, ','.repeat(20_000), 0.2), /took longer than 0\.2 seconds/);
  assert.ok(Date.now() - started < 10_000);
});

for (const [name, checks, message] of [
  ['not a list', 'npm test', /checks must be a list/],
  ['a number as a check', [1], /check 1 of checks must be a command or an object/],
  ['no command', [{ expect: 'ok' }], /check 1 of checks needs "run"/],
  ['a misspelled key', ['a', { run: 'a', expect: '(1)', atleast: 1 }], /check 2 of checks has the unknown key "atleast"/],
  ['a broken pattern', [{ run: 'a', expect: '(' }], /check 1 of checks: "expect" is not a valid pattern/],
  ['an empty pattern', [{ run: 'a', expect: '' }], /"expect" must be a pattern/],
  ['atLeast without a pattern', [{ run: 'a', atLeast: 1 }], /"atLeast" needs "expect"/],
  ['atLeast without a group', [{ run: 'a', expect: 'ok (?:\\d+)', atLeast: 1 }], /"atLeast" needs a group/],
  ['atLeast that is no number', [{ run: 'a', expect: '(\\d+)', atLeast: '200' }], /"atLeast" must be a number/],
]) {
  test(`checks with ${name} are refused`, () => assert.throws(() => parseChecks(checks), message));
}
