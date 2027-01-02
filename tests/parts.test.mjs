import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');

test('every part of a divided test file is run by a file of its own', () => {
  const files = readdirSync(new URL('.', import.meta.url)).filter((file) => file.endsWith('.test.mjs')).sort();
  const divided = files.flatMap((file) => {
    const parts = read(file).match(/^const test = testsInParts\(import\.meta\.url, (\d+)\);$/m)?.[1];
    return parts ? [[file, Number(parts)]] : [];
  });
  assert.ok(divided.length);
  const wanted = divided.flatMap(([file, parts]) => Array.from({ length: parts - 1 }, (_, i) => [file.replace('.test.', `-${i + 2}.test.`), `import './${file}?part=${i + 2}';\n`]));
  assert.deepEqual(files.filter((file) => /^import '.*\?part=/.test(read(file))), wanted.map(([name]) => name).sort());
  for (const [name, text] of wanted) assert.equal(read(name), text);
});
