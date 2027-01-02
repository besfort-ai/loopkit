import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { collectProof, proofNote, proofProblem, readProof } from '../scripts/lib/proof.mjs';
import { fakePng, pngChunk } from './fake-png.mjs';

const MB = 1024 * 1024;
const BOTH = { 'desktop.png': fakePng(1440), 'mobile.png': fakePng(390) };

// A folder as the checks leave it.
function folder(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, data] of Object.entries({ 'report.json': '{"consoleErrors":[],"failedRequests":[]}', ...files })) writeFileSync(join(dir, name), data);
  return dir;
}

test('only the picture of a screenshot is taken, not what else the file holds', (t) => {
  const hidden = 'PROJ-7 hidden text';
  const mobile = fakePng(390, { extra: [pngChunk('tEXt', Buffer.from(`Comment\0${hidden}`))], tail: hidden });
  assert.ok(mobile.includes(hidden));
  const proof = readProof(folder(t, { ...BOTH, 'mobile.png': mobile }));
  assert.equal(proofProblem(proof), '');
  assert.deepEqual(proof.shots[1].data, fakePng(390));
});

test('the proof in an outbox is cleaned too, because anyone who can write there can change it', (t) => {
  const named = { name: 'mobile.png', data: fakePng(390, { tail: 'hidden text' }) };
  const { shots } = proofNote({ shots: [named] });
  const outbox = folder(t, { 'some-id.mobile.png': named.data });
  const proof = collectProof(outbox, 'some-id', { consoleErrors: [], failedRequests: [], shots });
  assert.deepEqual(proof.shots, [{ name: 'mobile.png', data: fakePng(390) }]);
});

test('a file that is no whole picture is no screenshot', (t) => {
  const row = 1 + 390 * 3;
  for (const [what, data] of [
    ['only a header', fakePng(390).subarray(0, 33)],
    ['a body that is no picture', fakePng(390, { body: Buffer.from('notes') })],
    ['data after the pixels in the same chunk', fakePng(390, { body: Buffer.concat([deflateSync(Buffer.alloc(8 * row)), Buffer.from('notes')]) })],
    ['too few rows', fakePng(390, { pixels: Buffer.alloc(7 * row) })],
    ['too many rows', fakePng(390, { pixels: Buffer.alloc(9 * row) })],
    ['a filter that does not exist', fakePng(390, { pixels: Buffer.alloc(8 * row, 65) })],
    ['transparency, which can hide text', fakePng(390, { color: 6, pixels: Buffer.alloc(8 * (1 + 390 * 4)) })],
    ['no end', fakePng(390).subarray(0, -12)],
    ['no rows', fakePng(390, { height: 0 })],
    ['too high', fakePng(390, { height: 16385 })],
    ['another width', fakePng(391)],
  ]) {
    assert.match(proofProblem(readProof(folder(t, { ...BOTH, 'mobile.png': data }))), /^mobile\.png is not a screenshot that counts/, what);
  }
});

test('a link in place of a screenshot is not followed', (t) => {
  const dir = folder(t, { 'desktop.png': BOTH['desktop.png'] });
  symlinkSync(join(folder(t, BOTH), 'mobile.png'), join(dir, 'mobile.png'));
  assert.match(proofProblem(readProof(dir)), /^mobile\.png is not a screenshot that counts/);
});

test('a screenshot can have 5 MB and no more', (t) => {
  // Noise, which can't be made smaller.
  const noise = (height) => {
    const pixels = randomBytes(height * (1 + 1440 * 3));
    for (let row = 0; row < height; row += 1) pixels[row * (1 + 1440 * 3)] = 0;
    return fakePng(1440, { height, pixels });
  };
  const [fits, tooLarge] = [noise(1210), noise(1220)];
  assert.ok(fits.length < 5 * MB && tooLarge.length > 5 * MB);
  assert.equal(proofProblem(readProof(folder(t, { ...BOTH, 'desktop.png': fits }))), '');
  assert.match(proofProblem(readProof(folder(t, { ...BOTH, 'desktop.png': tooLarge }))), /^desktop\.png is not a screenshot that counts/);
});

test('there can be 12 screenshots, and one more is refused instead of left out', (t) => {
  const many = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`page-${i}.png`, fakePng(i % 2 ? 390 : 1440)]));
  const proof = readProof(folder(t, many(12)));
  assert.equal(proofProblem(proof), '');
  assert.equal(proof.shots.length, 12);
  assert.match(proofProblem(readProof(folder(t, many(13)))), /13 screenshots.* 12/);
  const { shots } = proofNote(proof);
  const claimed = { consoleErrors: [], failedRequests: [], shots: [...shots, { ...shots[0], name: 'more.png' }] };
  assert.match(proofProblem(collectProof(folder(t, {}), 'some-id', claimed)), /13 screenshots.* 12/);
});

test('a file with a name that does not fit is named instead of left out', (t) => {
  for (const name of ['Settings-Mobile.png', 'page mobile.png', 'mobile.jpg']) {
    const problem = proofProblem(readProof(folder(t, { 'desktop.png': BOTH['desktop.png'], [name]: BOTH['mobile.png'] })));
    assert.ok(problem.includes(JSON.stringify(name)), problem);
  }
  const claim = (...names) => proofProblem(collectProof(folder(t, {}), 'some-id', { consoleErrors: [], failedRequests: [], shots: names.map((name) => ({ name })) }));
  assert.match(claim('../mobile.png'), /"\.\.\/mobile\.png"/);
  assert.match(claim(['mobile.png']), /\["mobile\.png"\]/);
  assert.match(claim('mobile.png', 'mobile.png'), /more than once/);
});

test('a reason never repeats a secret the browser saw', () => {
  const key = `ghp_${'a'.repeat(36)}`;
  const problem = proofProblem({ consoleErrors: [`bad token ${key}`], failedRequests: [], shots: [] });
  assert.match(problem, /looks like it holds a secret/);
  assert.ok(!problem.includes(key));
});
