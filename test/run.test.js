import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOnce } from '../src/run.js';
import { parseSources, parseProfile } from '../src/config.js';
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
  if (u.startsWith('https://limited.test')) return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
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
  assert.ok(hashKey('https://lab.test/x') in result.state.sent);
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

// ---------- repeats, private log, public summary ----------

import { splitKnown } from '../src/pipeline/known.js';
import { publicSourceLabel, scrubAccount } from '../src/run.js';
import { candidate } from './helpers/fixtures.js';

test('splitKnown catches another outlet telling a known story, within its topic', () => {
  const known = [
    { titles: ['OpenAI launches GPT-7 with a million-token context', 'OpenAI lanza GPT-7'], topic: 'ai', key: 'pool-1' },
    { titles: ['El Barça ficha a un central del Ajax'], topic: 'football' },
  ];
  const same = candidate({ topic: 'ai', title: 'OpenAI launches GPT-7 with million-token context window' });
  const told = candidate({ topic: 'football', title: 'El Barça ficha a un central del Ajax hoy' });
  const other = candidate({ topic: 'ai', title: 'Google releases Gemini 4 for developers' });
  const wrongTopic = candidate({ topic: 'politics', title: 'El Barça ficha a un central del Ajax' });
  const { fresh, repeats } = splitKnown([same, told, other, wrongTopic], known);
  assert.deepEqual(fresh, [other, wrongTopic]);
  assert.deepEqual(repeats.map((r) => r.known.key ?? null), ['pool-1', null]);
});

test('hourly: a repeat of a pooled story skips the AI and adds its outlet to the pool', async () => {
  const pooled = {
    key: 'https://lab.test/x-old', memberKeys: ['https://lab.test/x-old'], topic: 'ai', title: 'Lab releases Model X', titleEs: 'Lab lanza Model X',
    sourceId: 's', official: false, url: 'https://lab.test/x-old', publishedAt: NOW.toISOString(), summary: '', sources: 1, objective: 1,
    aiScore: 8, score: 8, reason: '', summaryEs: '', tags: [], scoredAt: NOW.toISOString(),
  };
  const calls = [];
  const spy = async (url, init) => { if (String(url).includes('googleapis')) calls.push(JSON.parse(init.body)); return fetchImpl(url, init); };
  const result = await runOnce({ ...base, fetchImpl: spy, mode: 'hourly', state: warm({ pool: { [pooled.key]: pooled } }), send: async () => {} });
  const scoredTitles = calls.flatMap((b) => b.messages[1].content.split('\n').slice(1).map((l) => JSON.parse(l).titular));
  assert.deepEqual(scoredTitles, ['Lab paper on ethics']); // Model X never reached the AI
  assert.deepEqual(result.state.pool[pooled.key].memberKeys, [pooled.key, 'https://lab.test/x']);
  assert.equal(result.state.pool[pooled.key].sources, 2);
  assert.ok(hashKey('https://lab.test/x') in result.state.seen);
});

test('the private log has the scores; the public summary hides source names and account ids', async () => {
  const reports = [];
  const result = await runOnce({ ...base, mode: 'hourly', state: warm(), send: async () => {}, report: async (t) => reports.push(t) });
  const lines = result.log;
  assert.deepEqual(lines[0], { at: NOW.toISOString(), run: 'hourly', type: 'sources', failed: ['limited (HTTP 429 : slow down)'] });
  const scores = lines.filter((l) => l.title);
  assert.deepEqual(scores.map((l) => [l.title, l.ai, l.out]).sort(), [['Lab paper on ethics', 6, 'pool'], ['Lab releases Model X', 10, 'aviso']]);
  const text = reports.join('\n');
  assert.match(text, /❌ #2 rss \(HTTP 429\)/);
  assert.doesNotMatch(text, /limited/);

  const label = publicSourceLabel(sources);
  assert.equal(label('lab (fetch failed: getaddrinfo ENOTFOUND lab.test)'), '#1 rss (error de red)');
  assert.equal(label('lab (Team "Secret FC" not found)'), '#1 rss (otro error)');
  assert.equal(scrubAccount('Limit 8000 in organization `org_01abcXYZ` service tier'), 'Limit 8000 in organization `org_…` service tier');
});

test('chat first: a pause asked this hour holds the alert; sent messages are remembered', async () => {
  const chatFetch = async (url, init) => {
    if (String(url).includes('googleapis.com') && JSON.parse(init.body).messages[0].content.includes('Te llegan sus mensajes')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [{ id: 0, intent: 'silencio', hours: 2 }] }) } }] }));
    }
    return fetchImpl(url, init);
  };
  const sent = [];
  const send = async (text, options) => { sent.push({ text, ...options }); return { messageId: 300 + sent.length }; };
  const readUpdates = async () => ({ messages: [{ updateId: 5, id: 9, text: 'silencio 2 h', date: NOW, replyTo: null, quote: null, replyText: null }], nextOffset: 6 });
  const paused = await runOnce({ ...base, fetchImpl: chatFetch, mode: 'hourly', state: warm(), send, readUpdates });
  assert.equal(sent.length, 1); // only the "de acuerdo" reply
  assert.equal(sent[0].replyTo, 9);
  assert.ok(paused.state.muteUntil);
  assert.equal(paused.state.telegram.offset, 6);
  assert.ok('https://lab.test/x' in paused.state.pool); // the alert waits for the briefing

  const loud = await runOnce({ ...base, mode: 'hourly', state: warm(), send, readUpdates: async () => ({ messages: [], nextOffset: undefined }) });
  const id = Object.keys(loud.state.messages)[0];
  assert.equal(loud.state.messages[id].kind, 'alert');
  assert.deepEqual(loud.state.messages[id].items.map((i) => i.url), ['https://lab.test/x']);
});

test('chat adjustments go to the writing instructions, not to what is chosen', async () => {
  const systems = [];
  const capture = async (url, init) => {
    if (String(url).includes('googleapis.com')) systems.push(JSON.parse(init.body).messages[0].content);
    return fetchImpl(url, init);
  };
  const preferences = [{ at: 'a', text: 'Quiere más IA' }, { at: 'b', text: 'Titulares sin emojis', kind: 'ajuste' }];
  await runOnce({ ...base, fetchImpl: capture, mode: 'hourly', state: warm(), preferences, send: async () => ({ messageId: 1 }) });
  const scoring = systems[0];
  assert.match(scoring, /pedido por el chat \(pesan en la nota[^\n]*\n- Quiere más IA\n/);
  assert.match(scoring, /Ajustes de redacción[^\n]*\n- Titulares sin emojis\n/);
  assert.doesNotMatch(scoring.split('Ajustes de redacción')[0], /sin emojis/);
});

test('briefing with "Aprende algo hoy": the piece is sent, remembered for replies and not repeated', async () => {
  const learnProfile = { ...runProfile, learn: parseProfile(`topics: { x: { label: x, max_items: 1, threshold: 1, interest: x } }\nlearn: { categories: ['Wikipedia:Artículos buenos'] }\nllm: { briefing: [a], providers: { a: { api: gemini, model: m } } }`).learn };
  const wikiFetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === 'es.wikipedia.org') {
      if (u.searchParams.get('list')) return Response.json({ query: { categorymembers: [{ ns: 0, title: 'Pulpo' }] } });
      return Response.json({ query: { pages: [{ title: 'Pulpo', extract: 'El pulpo es un molusco. '.repeat(40), fullurl: 'https://es.wikipedia.org/wiki/Pulpo' }] } });
    }
    if (String(url).includes('googleapis.com') && JSON.parse(init.body).messages[0].content.includes('Aprende algo hoy')) {
      const reply = { id: 0, headline: 'Tres corazones', text: 'El pulpo tiene tres corazones y la sangre azul por la hemocianina.', category: 'naturaleza' };
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    }
    return fetchImpl(url, init);
  };
  const sent = [];
  let id = 100;
  const result = await runOnce({ ...base, profile: learnProfile, fetchImpl: wikiFetch, mode: 'daily', state: warm(), send: async (text) => (sent.push(text), { messageId: ++id }) });
  assert.match(sent.at(-1), /Aprende algo hoy/);
  assert.deepEqual(result.state.learned.map((l) => [l.title, l.category]), [['Pulpo', 'naturaleza']]);
  const told = Object.values(result.state.messages).flatMap((m) => m.items);
  assert.ok(told.some((i) => i.topic === 'aprende' && i.url === 'https://es.wikipedia.org/wiki/Pulpo'));

  // Next day the only article was already told: no piece, and the briefing still goes out.
  const again = await runOnce({ ...base, profile: learnProfile, fetchImpl: wikiFetch, mode: 'daily', state: { ...warm(), learned: result.state.learned }, send: async (text) => (sent.push(text), { messageId: ++id }) });
  assert.doesNotMatch(sent.at(-1), /Aprende algo hoy/);
  assert.equal(again.state.learned.length, 1);
});
