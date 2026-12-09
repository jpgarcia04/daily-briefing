import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchText, retryAfterMs } from '../src/http.js';

test('retryAfterMs reads seconds, caps long waits and falls back', () => {
  assert.equal(retryAfterMs('2', 5000), 2000);
  assert.equal(retryAfterMs('3600', 5000), 15000);
  assert.equal(retryAfterMs(null, 5000), 5000);
  assert.equal(retryAfterMs('garbage', 5000), 5000);
});

test('fetchText retries once on 429 and then succeeds', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return calls === 1
      ? new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } })
      : new Response('<rss/>', { status: 200 });
  };
  assert.equal(await fetchText('https://x.test', { fetchImpl }), '<rss/>');
  assert.equal(calls, 2);
});

test('fetchText gives up after the retry budget', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response('', { status: 429 });
  };
  await assert.rejects(fetchText('https://x.test', { fetchImpl, retryDelayMs: 0 }), /HTTP 429/);
  assert.equal(calls, 2);
});

test('fetchText does not retry other errors', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response('', { status: 404 });
  };
  await assert.rejects(fetchText('https://x.test', { fetchImpl }), /HTTP 404/);
  assert.equal(calls, 1);
});
