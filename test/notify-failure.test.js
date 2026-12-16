import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureStreak, shouldNotify, failureMessage, NOTIFY_EVERY } from '../scripts/notify-failure.js';

test('the streak counts failed runs in a row, skipping cancelled ones and this run', () => {
  const runs = [
    { id: 9, conclusion: 'failure' }, // this run, if listed
    { id: 8, conclusion: 'failure' },
    { id: 7, conclusion: 'cancelled' },
    { id: 6, conclusion: 'failure' },
    { id: 5, conclusion: 'success' },
    { id: 4, conclusion: 'failure' },
  ];
  assert.equal(failureStreak(runs, 9), 2);
  assert.equal(failureStreak([{ id: 1, conclusion: 'success' }], 9), 0);
});

test('notifies the first failure, then one every few in a row', () => {
  const notified = Array.from({ length: 13 }, (_, streak) => shouldNotify(streak));
  assert.deepEqual(notified.flatMap((n, i) => (n ? [i] : [])), [0, NOTIFY_EVERY - 1, 2 * NOTIFY_EVERY - 1]);
});

test('the notice escapes the error and links the run', () => {
  const text = failureMessage({ error: 'Invalid profile:\n  - topics.ai.threshold: <bad>', streak: 5, runUrl: 'https://github.com/o/r/actions/runs/1' });
  assert.match(text, /&lt;bad&gt;/);
  assert.match(text, /Lleva 6 ejecuciones seguidas/);
  assert.match(text, /<a href="https:\/\/github.com\/o\/r\/actions\/runs\/1">/);
  assert.match(failureMessage({ error: '', streak: 0, runUrl: 'u' }), /antes de empezar/);
});
