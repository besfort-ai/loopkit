import assert from 'node:assert/strict';
import test from 'node:test';
import { breakerState, recordOutcome, stuckReason } from '../scripts/lib/breaker.mjs';

const limits = { failures: 3, cooldownMs: 1000 };

test('the breaker opens after enough failures among the last tasks, waits, and tries one again', () => {
  let data = {};
  for (const failed of [true, false, true]) data = recordOutcome(data, failed, 1, limits);
  assert.equal(breakerState(data, 0, limits).state, 'closed');
  data = recordOutcome(data, true, 1, limits);
  assert.deepEqual(breakerState(data, 1000, limits), { state: 'open', until: 1001 });
  assert.equal(breakerState(data, 1001, limits).state, 'half-open');
  const again = recordOutcome(data, true, 1000, limits);
  assert.equal(breakerState(again, 1500, limits).state, 'open');
  assert.equal(breakerState(recordOutcome(data, false, 1000, limits), 1000, limits).state, 'closed');
});

test('old failures leave the window, and 0 switches the breaker off', () => {
  let data = {};
  for (const failed of [true, true, false, false, false, false, true]) data = recordOutcome(data, failed, 1, limits);
  assert.equal(breakerState(data, 0, limits).state, 'closed');
  const off = { failures: 0, cooldownMs: 1000 };
  for (let i = 0; i < 9; i++) data = recordOutcome(data, true, 0, off);
  assert.equal(breakerState(data, 0, off).state, 'closed');
});

test('above five failures, that many tasks in a row have to fail', () => {
  const seven = { failures: 7, cooldownMs: 1000 };
  const after = (outcomes) => breakerState(outcomes.reduce((data, failed) => recordOutcome(data, failed, 1, seven), {}), 2, seven).state;
  assert.equal(after(Array(6).fill(true)), 'closed');
  assert.equal(after([...Array(6).fill(true), false, true]), 'closed');
  assert.equal(after(Array(7).fill(true)), 'open');
});

test('0 also ends a wait that has already begun', () => {
  const data = { openedAt: 1 };
  assert.equal(breakerState(data, 2, limits).state, 'open');
  assert.deepEqual(breakerState(data, 2, { ...limits, failures: 0 }), { state: 'closed' });
});

test('a task is stuck when the same failure or the same files keep coming back', () => {
  const attempt = (failure, files) => ({ failure, files });
  assert.equal(stuckReason([attempt('x', '1'), attempt('x', '2')]), '');
  assert.match(stuckReason([attempt('x 1.25s', '1'), attempt('y', '2'), attempt('x 3.5s', '3'), attempt('x 9.0s', '4')]), /same failure/);
  assert.match(stuckReason([attempt('a', '1'), attempt('b', '2'), attempt('c', '1'), attempt('d', '1')]), /same files/);
  assert.equal(stuckReason([attempt('x', '1'), attempt('x', '1'), ...['a', 'b', 'c', 'd', 'e'].map((n) => attempt(n, n))]), '');
});
