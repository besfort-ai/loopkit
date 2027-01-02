import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countLines } from '../scripts/lib/outbox.mjs';

const config = { generatedPaths: ['*_templ.go', 'gen/**'] };
// A section of a difference as git writes it, for a new file with one line.
const added = (name, line = 'x') => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+${line}\n`;
const generated = (diff) => countLines(config, diff).generated;

test('only a file that fits itself is generated, not one in a folder with such a name', () => {
  assert.deepEqual(countLines(config, added('web/x_templ.go')), { byHand: 0, generated: 3 });
  assert.deepEqual(countLines(config, added('x_templ.go/evil.go')), { byHand: 3, generated: 0 });
  assert.equal(generated(added('web/gen/a/b.go')), 3);
});

test('a renamed file counts as generated only when both names fit', () => {
  const renamed = (from, to) => `diff --git a/${from} b/${to}\n--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-a\n+b\n`;
  assert.equal(generated(renamed('a_templ.go', 'b_templ.go')), 4);
  assert.equal(generated(renamed('a_templ.go', 'evil.go')), 0);
  assert.equal(generated(renamed('evil.go', 'a_templ.go')), 0);
});

test('a name with a space is read whole, and a quoted name counts as written by hand', () => {
  assert.equal(generated('diff --git a/a b_templ.go b/a b_templ.go\n--- a/a b_templ.go\t\n+++ b/a b_templ.go\t\n@@ -1 +1 @@\n-a\n+b\n'), 4);
  assert.equal(generated('diff --git "a/\\t_templ.go" b/x_templ.go\n--- "a/\\t_templ.go"\n+++ b/x_templ.go\n@@ -1 +1 @@\n-a\n+b\n'), 0);
});

test('text inside a file can not start a section of its own', () => {
  for (const end of ['\r', '\u2028', '\u2029']) {
    const fake = ['', 'diff --git a/x_templ.go b/x_templ.go', '+++ b/x_templ.go', '@@ -0,0 +1 @@', ''].join(end);
    assert.deepEqual(countLines(config, added('evil.js', fake)), { byHand: 3, generated: 0 });
  }
});

test('without generatedPaths every line counts', () => {
  assert.deepEqual(countLines({ generatedPaths: [] }, added('x_templ.go')), { byHand: 3, generated: 0 });
});
