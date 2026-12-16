import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOnce } from '../src/run.js';
import { parseSources } from '../src/config.js';
import { emptyState, hashKey, trackFailures, longFailing } from '../src/state.js';
import { NOW, profile } from './helpers/fixtures.js';

// NOW is 13:00 in Madrid: a scheduled run sends the briefing unless it already went out today.
const env = { GEMINI_API_KEY: 'k' };
const sources = parseSources(`
sources:
  - { id: lab, type: rss, topic: ai, url: "https://lab.test/feed", name: The Lab }
  - { id: limited, type: rss, topic: ai, url: "https://limited.test/feed" }
`);
const runProfile = { ...profile, llm: { ...profile.llm, briefing: ['primary'] } };
const warm = (extra = {}) => ({ ...emptyState(), seen: { [hashKey('https://old.test/1')]: NOW.toISOString() }, ...extra });

const feed = (items) =>
  `<rss><channel>${items
    .map(([title, link, hoursAgo]) => `<item><title>${title}</title><link>${link}</link><pubDate>${new Date(NOW.getTime() - hoursAgo * 3_600_000).toUTCString()}</pubDate></item>`)
    .join('')}</channel></rss>`;

/** Lab feed, a source that answers 429, and a model that loves "Model X". */
const fetchImpl = async (url, init) => {
  const u = String(url);
  if (u.startsWith('https://lab.test')) return new Response(feed([['Lab releases Model X', 'https://lab.test/x', 1], ['Lab paper on ethics', 'https://lab.test/paper', 1]]));
  if (u.startsWith('https://limited.test')) return new Response('slow down', { status: 429 });
  if (u.includes('googleapis.com')) {
    const body = JSON.parse(init.body);
    const lines = body.messages[1].content.split('\n').slice(1).map((l) => JSON.parse(l));
    const items = lines.map((l) => ({ id: l.id, score: l.titular.includes('Model X') ? 10 : 6, title_es: l.titular, reason: 'Motivo' }));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
  }
  throw new Error(`unexpected ${u}`);
};
const base = { profile: runProfile, sources, now: NOW, env, fetchImpl, sleepImpl: async () => {}, persist: true };
const failing = async () => { throw new Error('Telegram sendMessage failed after 3 attempts: fetch failed'); };

test('hourly: if the alert cannot be sent, the hour is saved and the alert waits in the pool', async () => {
  const result = await runOnce({ ...base, mode: 'hourly', state: warm(), send: failing });
  assert.equal(result.task, 'hourly');
  assert.equal(result.sent, 0);
  assert.equal(result.total, 1);
  assert.match(String(result.error), /fetch failed/);
  assert.ok(hashKey('https://lab.test/x') in result.state.seen); // the AI work is not lost
  assert.deepEqual(Object.keys(result.state.pool).sort(), ['https://lab.test/paper', 'https://lab.test/x']);
  assert.deepEqual(result.state.sent, {});
  assert.equal(result.state.alerts.count, 0);
});

test('hourly: a delivered alert is recorded and leaves the pool', async () => {
  const sent = [];
  const result = await runOnce({ ...base, mode: 'hourly', state: warm(), send: async (text) => sent.push(text) });
  assert.equal(sent.length, 1);
  assert.equal(result.error, undefined);
  assert.ok('https://lab.test/x' in result.state.sent);
  assert.deepEqual(Object.keys(result.state.pool), ['https://lab.test/paper']);
  assert.deepEqual(result.state.alerts, { date: '2026-12-09', count: 1 });
  assert.deepEqual(result.state.recent.map((r) => r.topic), ['ai']);
  assert.ok('limited' in result.state.failures);
});

test('briefing: nothing delivered leaves lastBriefing and the pool for the next run', async () => {
  const pool = { 'https://p.test/1': { key: 'https://p.test/1', topic: 'ai', title: 'T', scoredAt: NOW.toISOString() } };
  const result = await runOnce({ ...base, mode: 'scheduled', state: warm({ pool }), send: failing });
  assert.equal(result.task, 'briefing');
  assert.equal(result.state.lastBriefing, null);
  assert.deepEqual(Object.keys(result.state.pool), ['https://p.test/1']);
  assert.ok(result.error);
});

test('briefing: once the first part is delivered it counts as sent, even if a later part fails', async () => {
  let n = 0;
  const flaky = async () => { if (++n > 1) throw new Error('boom'); };
  // Force a two-part briefing by giving each item a very long reason.
  const longFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://lab.test')) {
      return new Response(feed(Array.from({ length: 30 }, (_, i) => [`Asunto${i} sobre tema${i} concreto${i}`, `https://lab.test/x${i}`, 1])));
    }
    if (u.includes('googleapis.com')) {
      const body = JSON.parse(init.body);
      const lines = body.messages[1].content.split('\n').slice(1).map((l) => JSON.parse(l));
      const items = lines.map((l) => ({ id: l.id, score: 9, title_es: `${l.titular} ${'muy largo '.repeat(30)}`.slice(0, 200), reason: 'razón '.repeat(30).slice(0, 190) }));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
    }
    return fetchImpl(url, init);
  };
  const big = { ...runProfile, topics: { ...runProfile.topics, ai: { ...runProfile.topics.ai, max_items: 30, prefilter_cap: 40 } } };
  const result = await runOnce({ ...base, profile: big, fetchImpl: longFetch, mode: 'daily', state: warm(), send: flaky });
  assert.ok(result.total > 1, `expected a split briefing, got ${result.total} part(s)`);
  assert.equal(result.sent, 1);
  assert.ok(result.error);
  assert.equal(result.state.lastBriefing, '2026-12-09');
  assert.deepEqual(result.state.pool, {});
});

test('preview never returns a state to save', async () => {
  const result = await runOnce({ ...base, persist: false, mode: 'preview', state: warm(), send: async () => {} });
  assert.equal(result.state, null);
});

test('a source failing for a day is named in the briefing even with a 429', async () => {
  const yesterday = new Date(NOW.getTime() - 25 * 3_600_000);
  const state = warm({ failures: { limited: yesterday.toISOString() } });
  assert.deepEqual(longFailing(state, NOW), ['limited']);
  const texts = [];
  await runOnce({ ...base, mode: 'daily', state, send: async (t) => texts.push(t) });
  assert.match(texts.join('\n'), /Fuentes con problemas:<\/b> limited/);

  const fresh = [];
  await runOnce({ ...base, mode: 'daily', state: warm(), send: async (t) => fresh.push(t) });
  assert.doesNotMatch(fresh.join('\n'), /Fuentes con problemas/); // a fresh 429 passes by itself
});

test('trackFailures keeps when a streak started and forgets sources that work again', () => {
  const t1 = new Date('2026-12-09T10:00:00Z');
  const t2 = new Date('2026-12-09T11:00:00Z');
  let s = trackFailures(emptyState(), { checked: ['a', 'b'], failed: ['a'] }, t1);
  s = trackFailures(s, { checked: ['a', 'b'], failed: ['a', 'b'] }, t2);
  assert.deepEqual(s.failures, { a: t1.toISOString(), b: t2.toISOString() });
  s = trackFailures(s, { checked: ['a'], failed: [] }, t2);
  assert.deepEqual(s.failures, { b: t2.toISOString() });
});
