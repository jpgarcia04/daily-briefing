import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runHourly } from '../src/hourly.js';
import { runBriefing } from '../src/briefing.js';
import { parseSources } from '../src/config.js';
import { emptyState, hashKey } from '../src/state.js';
import { isQuiet } from '../src/schedule.js';
import { toPoolEntry, fromPoolEntry, poolForBriefing, worthPooling } from '../src/pipeline/pool.js';
import { composeAlert } from '../src/pipeline/compose.js';
import { NOW, profile, candidate } from './helpers/fixtures.js';

/** A state that already ran once (the first check never alerts). */
const warm = (extra = {}) => ({ ...emptyState(), seen: { [hashKey('https://old.test/1')]: NOW.toISOString() }, ...extra });

// NOW is 13:00 in Madrid: outside the quiet hours.
const env = { GEMINI_API_KEY: 'k' };
const sources = parseSources('sources:\n  - { id: lab, type: rss, topic: ai, url: "https://lab.test/feed", name: The Lab }');
const alertsProfile = {
  ...profile,
  topics: { ...profile.topics, ai: { ...profile.topics.ai, detail: 'summary', summary_words: 40 } },
  llm: { ...profile.llm, briefing: ['primary'] },
};

const feed = (items) =>
  `<rss><channel>${items
    .map(([title, link, hoursAgo]) => `<item><title>${title}</title><link>${link}</link><pubDate>${new Date(NOW.getTime() - hoursAgo * 3_600_000).toUTCString()}</pubDate></item>`)
    .join('')}</channel></rss>`;

/** Lab feed + a fake LLM that scores by title and writes summaries. */
function world({ items = [['Lab releases Model X', 'https://lab.test/x', 1], ['Lab tweaks its blog', 'https://lab.test/blog', 1], ['Lab paper on ethics', 'https://lab.test/paper', 1]], llmStatus = 200, scores = { 'Model X': 9, ethics: 6 }, tags = { 'Model X': ['lanzamiento'] }, retold = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://lab.test')) return new Response(feed(items));
    if (u.includes('googleapis.com')) {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (llmStatus !== 200) return new Response('{}', { status: llmStatus });
      if (body.messages[0].content.includes('verificador de repetidas')) {
        // retold: headline word -> the told story it retells ("Y1"); the rest are new.
        const news = body.messages[1].content.split('\n').filter((l) => /^N\d+:/.test(l));
        const reply = news.map((l) => {
          const id = l.split(':')[0];
          const hit = Object.keys(retold).find((k) => l.includes(k));
          return { id, same_as: hit ? retold[hit] : null };
        });
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: reply }) } }] }));
      }
      const lines = body.messages[1].content.split('\n').slice(1).map((l) => JSON.parse(l));
      const writing = body.messages[0].content.includes('Eres el redactor');
      const reply = lines.map((l) => {
        if (writing) return { id: l.id, summary_es: `Detalles: sale hoy, gratis, con contexto de un millón de tokens (${l.id})` };
        const hit = Object.keys(scores).find((k) => l.titular.includes(k));
        const tag = Object.keys(tags).find((k) => l.titular.includes(k));
        return { id: l.id, score: hit ? scores[hit] : 2, title_es: l.titular, summary_es: 'corto', tags: tag ? tags[tag] : [] };
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: reply }) } }] }));
    }
    throw new Error(`unexpected ${u}`);
  };
  return { fetchImpl, calls };
}

test('quiet hours work across midnight', () => {
  const at = (iso) => isQuiet(new Date(iso), 'Europe/Madrid', ['23:00', '09:00']);
  assert.equal(at('2026-12-09T22:30:00Z'), true); // 23:30 local
  assert.equal(at('2026-12-09T07:59:00Z'), true); // 08:59
  assert.equal(at('2026-12-09T08:00:00Z'), false); // 09:00
  assert.equal(at('2026-12-09T12:00:00Z'), false);
  assert.equal(isQuiet(new Date('2026-12-09T13:30:00Z'), 'Europe/Madrid', ['14:00', '15:00']), true);
});

test('hourly: sends what is worth seeing now, with sound for a big launch, and pools the rest', async () => {
  const { fetchImpl, calls } = world();
  const result = await runHourly({ profile: alertsProfile, sources, state: warm(), env, fetchImpl, now: NOW });
  assert.equal(calls.length, 2); // scoring + summary of the alert
  assert.equal(result.messages.length, 1);
  assert.match(result.messages[0], /🔔 <b>Para ahora<\/b> · 13:00/);
  assert.match(result.messages[0], /🤖 <b>IA<\/b>\n• <a href="https:\/\/lab\.test\/x">Lab releases Model X<\/a> <i>\(The Lab\)<\/i>\n   Detalles: sale hoy, gratis, con contexto de un millón de tokens/);
  assert.equal(result.silent, false); // lanzamiento with 9
  assert.deepEqual(result.alertedKeys, ['https://lab.test/x']);
  assert.deepEqual(Object.keys(result.pool), ['https://lab.test/paper']); // 6 = threshold 7 - 1; the 2 is dropped
  assert.equal(result.seenKeys.length, 3);
  assert.equal(result.stats.alerted, 1);
});

test('hourly: a high score without a loud tag goes out silently', async () => {
  const { fetchImpl } = world({ tags: {} });
  const result = await runHourly({ profile: alertsProfile, sources, state: warm(), env, fetchImpl, now: NOW });
  assert.equal(result.messages.length, 1);
  assert.equal(result.silent, true);
});

test('hourly: quiet hours, the daily limit or old news keep everything for the briefing', async () => {
  const night = new Date('2026-12-09T23:30:00Z');
  const r1 = await runHourly({ profile: alertsProfile, sources, state: warm(), env, fetchImpl: world({ items: [['Lab releases Model X', 'https://lab.test/x', -11]] }).fetchImpl, now: night });
  assert.equal(r1.messages.length, 0);
  assert.equal(r1.stats.skipped, 'horas de silencio');
  assert.deepEqual(Object.keys(r1.pool), ['https://lab.test/x']);

  const full = warm({ alerts: { date: '2026-12-09', count: 10 } });
  const r2 = await runHourly({ profile: alertsProfile, sources, state: full, env, fetchImpl: world().fetchImpl, now: NOW });
  assert.equal(r2.messages.length, 0);
  assert.match(r2.stats.skipped, /límite diario/);

  const r3 = await runHourly({ profile: alertsProfile, sources, state: warm(), env, fetchImpl: world({ items: [['Lab releases Model X', 'https://lab.test/x', 5]] }).fetchImpl, now: NOW });
  assert.equal(r3.messages.length, 0);
  assert.deepEqual(Object.keys(r3.pool), ['https://lab.test/x']);
});

test('hourly: what was read, sent or pooled is never read again; without a model nothing is marked', async () => {
  const state = { ...emptyState(), seen: { [hashKey('https://lab.test/blog')]: NOW.toISOString() }, sent: { 'https://lab.test/x': NOW.toISOString() } };
  const { fetchImpl, calls } = world();
  const result = await runHourly({ profile: alertsProfile, sources, state, env, fetchImpl, now: NOW });
  assert.equal(result.stats.fresh, 1);
  assert.equal(calls[0].messages[1].content.split('\n').length, 2); // header + one item

  const down = await runHourly({ profile: alertsProfile, sources, state: emptyState(), env, fetchImpl: world({ llmStatus: 429 }).fetchImpl, now: NOW, sleepImpl: async () => {} });
  assert.deepEqual(down.seenKeys, []);
  assert.equal(down.stats.skipped, 'sin IA');

  const none = await runHourly({ profile: alertsProfile, sources, state: { ...state, seen: { ...state.seen, [hashKey('https://lab.test/paper')]: NOW.toISOString() } }, env, fetchImpl, now: NOW });
  assert.equal(none.stats.skipped, 'nada nuevo');
});

test('hourly: stories already told reach the model as context', async () => {
  const state = { ...emptyState(), recent: [{ title: 'Lab lanza Model W', at: NOW.toISOString() }] };
  const { fetchImpl, calls } = world();
  await runHourly({ profile: alertsProfile, sources, state, env, fetchImpl, now: NOW });
  assert.match(calls[0].messages[0].content, /ya se le han contado[\s\S]*- Lab lanza Model W/);
});

test('hourly: an alert that retells a story already told is stopped and not pooled', async () => {
  // The real case: the BBC headline does not name the product, so no word match catches it.
  const told = { title: 'Lab lanza Model X con 100 millones en subvenciones', original: 'Lab launches Model X with $100M grants', at: NOW.toISOString(), topic: 'ai' };
  const items = [['Lab unveils hundreds of AI Model X discoveries', 'https://bbc.test/x', 1]];
  const { fetchImpl, calls } = world({ items, retold: { discoveries: 'Y1' } });
  const result = await runHourly({ profile: alertsProfile, sources, state: warm({ recent: [told] }), env, fetchImpl, now: NOW });
  assert.equal(result.messages.length, 0);
  assert.equal(result.stats.retold, 1);
  assert.equal(result.stats.skipped, 'ya contado');
  assert.deepEqual(result.pool, {});
  assert.deepEqual(result.seenKeys, ['https://bbc.test/x']); // read: it does not come back next hour
  assert.equal(result.log.find((l) => l.title?.includes('discoveries'))?.out, 'repetida', JSON.stringify(result.log));
  const check = calls.find((c) => c.messages[0].content.includes('verificador'));
  assert.match(check.messages[1].content, /Y1: Lab lanza Model X con 100 millones en subvenciones \| original: Lab launches Model X/);
  assert.equal(calls.length, 2); // scoring + the check; no summary written for nothing
});

test('hourly: a really new story still goes out after the check', async () => {
  const told = { title: 'Lab lanza Model W', at: NOW.toISOString(), topic: 'ai' };
  const { fetchImpl } = world();
  const result = await runHourly({ profile: alertsProfile, sources, state: warm({ recent: [told] }), env, fetchImpl, now: NOW });
  assert.equal(result.messages.length, 1);
  assert.equal(result.stats.retold, 0);
});

test('briefing: a pooled story already told in an alert is left out', async () => {
  const pooled = (title, url) => ({ ...candidate({ topic: 'ai', title, url }), aiScore: 9, score: 9, titleEs: title, reason: '', summaryEs: 'corto', tags: [] });
  const pool = [pooled('Lab unveils Model Z discoveries', 'https://bbc.test/z'), pooled('Lab ships Model Q', 'https://lab.test/q')];
  const known = [{ title: 'Lab lanza Model Z', topic: 'ai' }];
  const { fetchImpl } = world({ items: [], retold: { 'Model Z': 'Y1' } });
  const { messages, stats, sentKeys, log } = await runBriefing({ profile: alertsProfile, sources, env, fetchImpl, now: NOW, pool, known });
  assert.equal(stats.retold, 1);
  assert.doesNotMatch(messages.join('\n'), /Model Z/);
  assert.match(messages.join('\n'), /Model Q/);
  assert.deepEqual(sentKeys, ['https://lab.test/q']);
  assert.equal(log.find((l) => l.title?.includes('Model Z'))?.out, 'repetida');
});

test('pool entries survive the JSON round trip and age out per topic', () => {
  const c = { ...candidate({ topic: 'ai', content: 'x'.repeat(3000), memberKeys: ['a', 'b'] }), aiScore: 7, score: 7, titleEs: 'T', reason: '', summaryEs: 's', tags: [] };
  const entry = JSON.parse(JSON.stringify(toPoolEntry(c, NOW)));
  assert.equal(entry.content.length, 1500);
  const back = fromPoolEntry(entry);
  assert.equal(back.publishedAt.getTime(), c.publishedAt.getTime());
  assert.deepEqual(back.memberKeys, ['a', 'b']);
  const old = { ...entry, publishedAt: new Date(NOW.getTime() - 30 * 3_600_000).toISOString() };
  assert.equal(poolForBriefing({ a: entry, b: old }, profile, NOW).length, 1); // ai max_age 26 h
  assert.equal(worthPooling({ ...c, score: 5 }, profile), false);
  assert.equal(worthPooling({ ...c, topic: 'football', score: 3, tags: ['fichaje'] }, profile), true);
});

test('briefing: pooled items are chosen even when the model fails now', async () => {
  const pooled = { ...candidate({ topic: 'ai', title: 'Pooled launch', url: 'https://lab.test/pooled' }), aiScore: 9, score: 9, titleEs: 'Lanzamiento guardado', reason: '', summaryEs: 'corto', tags: [] };
  const { fetchImpl } = world({ llmStatus: 503 });
  const { messages, stats, sentKeys } = await runBriefing({ profile: alertsProfile, sources, env, fetchImpl, now: NOW, pool: [pooled], sleepImpl: async () => {} });
  assert.equal(stats.pooled, 1);
  assert.equal(stats.model, null);
  assert.match(messages[0], /Lanzamiento guardado/);
  assert.doesNotMatch(messages[0], /Hoy sin IA/);
  assert.ok(sentKeys.includes('https://lab.test/pooled'));
});

test('alert message groups items by section, like the briefing', () => {
  const item = { ...candidate({ topic: 'ai' }), titleEs: 'Titular', summaryEs: 'Resumen con datos: sale hoy, gratis y sin lista de espera.', aiScore: 9, score: 9, reason: '', tags: [] };
  const [message] = composeAlert([{ name: 'ai', topic: { ...profile.topics.ai, detail: 'summary' }, matches: [], items: [item] }], { now: NOW, timeZone: 'Europe/Madrid' });
  assert.match(message, /^🔔 <b>Para ahora<\/b> · 13:00\n\n🤖 <b>IA<\/b>\n• <a href="[^"]+">Titular<\/a> <i>\([^)]+\)<\/i>\n   Resumen con datos: sale hoy, gratis y sin lista de espera\.$/);
});

test('hourly: the very first check only pools, it never sends a burst', async () => {
  const result = await runHourly({ profile: alertsProfile, sources, state: emptyState(), env, fetchImpl: world().fetchImpl, now: NOW });
  assert.equal(result.messages.length, 0);
  assert.match(result.stats.skipped, /primera revisión/);
  assert.ok('https://lab.test/x' in result.pool);
});

test('hourly: at most max_items_per_topic per section, and a topic can be stricter', async () => {
  const items = [['Model X for phones', 'https://lab.test/x1', 1], ['Robots get Model X brains', 'https://lab.test/x2', 1], ['Cheaper Model X pricing announced today', 'https://lab.test/x3', 1]];
  const capped = await runHourly({ profile: alertsProfile, sources, state: warm(), env, fetchImpl: world({ items }).fetchImpl, now: NOW });
  assert.equal(capped.stats.alerted, 2);
  assert.equal(Object.keys(capped.pool).length, 1); // the third waits for the briefing

  const strict = { ...alertsProfile, topics: { ...alertsProfile.topics, ai: { ...alertsProfile.topics.ai, alert_min_score: 9.5 } } };
  const none = await runHourly({ profile: strict, sources, state: warm(), env, fetchImpl: world().fetchImpl, now: NOW });
  assert.equal(none.stats.alerted, 0);
});
