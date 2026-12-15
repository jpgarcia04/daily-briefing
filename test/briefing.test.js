import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBriefing, isTemporary } from '../src/briefing.js';
import { parseSources } from '../src/config.js';
import { NOW, profile, batchSize } from './helpers/fixtures.js';

const rss = (items) =>
  `<rss><channel>${items
    .map(([title, link, hoursAgo]) => `<item><title>${title}</title><link>${link}</link><pubDate>${new Date(NOW.getTime() - hoursAgo * 3_600_000).toUTCString()}</pubDate></item>`)
    .join('')}</channel></rss>`;

const sources = parseSources(`
sources:
  - { id: lab, type: rss, topic: ai, url: "https://lab.test/feed", official: true, name: The Lab }
  - { id: broken, type: rss, topic: ai, url: "https://broken.test/feed" }
`);

function fakeWorld({ llmStatus = 200 } = {}) {
  const llmCalls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://lab.test')) {
      return new Response(rss([
        ['Lab releases Model X', 'https://lab.test/x', 3],
        ['Lab hires a new CFO', 'https://lab.test/cfo', 5],
        ['Old news', 'https://lab.test/old', 100],
      ]));
    }
    if (u.startsWith('https://broken.test')) return new Response('nope', { status: 500 });
    if (u.includes('googleapis.com')) {
      const body = JSON.parse(init.body);
      llmCalls.push(body);
      if (llmStatus !== 200) return new Response('{}', { status: llmStatus });
      if (body.messages[0].content.includes('Eres el redactor')) {
        const items = body.messages[1].content.split('\n').slice(1).map((l) => ({ id: JSON.parse(l).id, summary_es: 'Resumen largo: sale hoy, cuesta diez euros al mes y mejora el código.' }));
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
      }
      const n = batchSize(body);
      const items = Array.from({ length: n }, (_, id) => {
        const line = JSON.parse(body.messages[1].content.split('\n')[id + 1]);
        const launch = line.titular.includes('Model X');
        return { id, score: launch ? 9 : 2, title_es: launch ? 'El laboratorio lanza Model X' : 'Fichan a un CFO', reason: launch ? 'Lanzamiento de modelo' : 'Irrelevante' };
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
    }
    throw new Error(`unexpected ${u}`);
  };
  return { fetchImpl, llmCalls };
}

const oneProvider = { ...profile, llm: { ...profile.llm, briefing: ['primary'] } };

test('end to end: collects, filters, scores in one call and composes', async () => {
  const { fetchImpl, llmCalls } = fakeWorld();
  const { messages, stats, sentKeys } = await runBriefing({ profile: oneProvider, sources, env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: NOW });

  assert.equal(llmCalls.length, 1);
  assert.equal(batchSize(llmCalls[0]), 2); // old news filtered before the AI
  assert.equal(messages.length, 1);
  assert.match(messages[0], /<a href="https:\/\/lab\.test\/x">El laboratorio lanza Model X<\/a> <i>\(The Lab\)<\/i>/);
  assert.doesNotMatch(messages[0], /CFO/);
  assert.match(messages[0], /Fuentes con problemas:<\/b> broken/);
  assert.deepEqual(sentKeys, ['https://lab.test/x']);
  assert.equal(stats.model, 'primary');
  assert.equal(stats.collected, 3);
  assert.equal(stats.candidates, 2);
  assert.match(stats.failedSources[0], /broken \(HTTP 500/);
});

test('end to end without AI still sends something and says why', async () => {
  const { fetchImpl } = fakeWorld({ llmStatus: 429 });
  const { messages, stats } = await runBriefing({ profile: oneProvider, sources, env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: NOW, sleepImpl: async () => {} });
  assert.equal(stats.model, null);
  assert.match(messages[0], /Hoy sin IA/);
  assert.match(messages[0], /Lab releases Model X/); // original title, ranked by signals
});

test('already-sent keys are not repeated', async () => {
  const { fetchImpl } = fakeWorld();
  const { stats } = await runBriefing({
    profile: oneProvider, sources, env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: NOW,
    alreadySent: new Set(['https://lab.test/x']),
  });
  assert.equal(stats.candidates, 1);
  assert.equal(stats.selected, 0);
});

test('summary topics get a second call that writes the long summaries', async () => {
  const { fetchImpl, llmCalls } = fakeWorld();
  const summaryProfile = { ...oneProvider, topics: { ...oneProvider.topics, ai: { ...oneProvider.topics.ai, detail: 'summary', summary_words: 70 } } };
  const { messages, stats } = await runBriefing({ profile: summaryProfile, sources, env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: NOW });
  assert.equal(llmCalls.length, 2);
  assert.match(messages[0], /\n   Resumen largo: sale hoy, cuesta diez euros al mes y mejora el código\./);
  assert.deepEqual(stats.summaries, { items: 1, written: 1, dropped: 0, pagesRead: 0, blocked: 0, models: ['primary'] });
});

test('a rate-limited source is temporary and stays out of the message', () => {
  assert.equal(isTemporary('HTTP 429 Too Many Requests'), true);
  assert.equal(isTemporary('HTTP 503'), true);
  assert.equal(isTemporary('HTTP 404 Not Found'), false);
  assert.equal(isTemporary('Missing FOOTBALL_DATA_TOKEN secret'), false);
  assert.equal(isTemporary(undefined), false);
});
