import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectSections } from '../src/pipeline/select.js';
import { composeBriefing, splitMessages, visibleLength, escapeHtml } from '../src/pipeline/compose.js';
import { NOW, hoursAgo, profile, candidate, item } from './helpers/fixtures.js';

const scored = (overrides) => {
  const c = candidate(overrides);
  return { aiScore: overrides.score ?? 5, titleEs: c.title, reason: '', tags: [], ...c, score: overrides.score ?? 5, ...overrides };
};

test('with AI: threshold, max per topic and best first', () => {
  const items = [
    scored({ topic: 'ai', score: 7 }),
    scored({ topic: 'ai', score: 9.5 }),
    scored({ topic: 'ai', score: 8 }),
    scored({ topic: 'ai', score: 6.9 }),
    scored({ topic: 'politics', score: 8.5 }), // under 9
  ];
  const sections = selectSections(items, [], profile, { aiUsed: true });
  assert.deepEqual(sections.map((s) => s.name), ['ai']);
  assert.deepEqual(sections[0].items.map((i) => i.score), [9.5, 8]); // max 2
});

test('always tags pass under the threshold, up to always_max', () => {
  const items = [
    scored({ topic: 'football', score: 3, tags: ['lesion'] }),
    scored({ topic: 'football', score: 4, tags: ['fichaje'] }),
    scored({ topic: 'football', score: 8 }),
    scored({ topic: 'football', score: 2, tags: ['rumor'] }),
  ];
  const [football] = selectSections(items, [], profile, { aiUsed: true });
  assert.deepEqual(football.items.map((i) => [i.score, i.tags[0]]), [[8, undefined], [4, 'fichaje']]);
});

test('max_per_source: the next sources take the places, and tagged items count too', () => {
  const limited = (name, max_per_source) => ({ ...profile, topics: { ...profile.topics, [name]: { ...profile.topics[name], max_per_source } } });
  const ai = [
    scored({ topic: 'ai', score: 9, sourceId: 'busy' }),
    scored({ topic: 'ai', score: 8.5, sourceId: 'busy' }),
    scored({ topic: 'ai', score: 7, sourceId: 'other' }),
  ];
  assert.deepEqual(selectSections(ai, [], limited('ai', 1), { aiUsed: true })[0].items.map((i) => i.score), [9, 7]);
  assert.deepEqual(selectSections(ai, [], profile, { aiUsed: true })[0].items.map((i) => i.score), [9, 8.5]);

  const football = [
    scored({ topic: 'football', score: 5, tags: ['lesion'], sourceId: 'busy' }),
    scored({ topic: 'football', score: 4, tags: ['lesion'], sourceId: 'busy' }), // over always_max: takes no place
    scored({ topic: 'football', score: 9, sourceId: 'busy' }),
    scored({ topic: 'football', score: 8, sourceId: 'busy' }),
    scored({ topic: 'football', score: 7, sourceId: 'other' }),
  ];
  assert.deepEqual(selectSections(football, [], limited('football', 2), { aiUsed: true })[0].items.map((i) => i.score), [9, 7, 5]);
});

test('items the model skipped never pass', () => {
  const items = [scored({ topic: 'ai', score: 10, aiScore: null })];
  assert.deepEqual(selectSections(items, [], profile, { aiUsed: true }), []);
});

test('without AI: top 2 by objective signals and strict topics stay silent', () => {
  const items = [
    scored({ topic: 'ai', objective: 1 }),
    scored({ topic: 'ai', objective: 5 }),
    scored({ topic: 'ai', objective: 3 }),
    scored({ topic: 'politics', objective: 9 }),
  ];
  const sections = selectSections(items, [], profile, { aiUsed: false });
  assert.deepEqual(sections.map((s) => s.name), ['ai']);
  assert.deepEqual(sections[0].items.map((i) => i.objective), [5, 3]);
});

test('matches come first in their section, result before next match', () => {
  const next = item({ topic: 'football', title: 'Próximo partido: Barça - Madrid', extra: { kind: 'next' }, publishedAt: new Date(NOW.getTime() + 86_400_000) });
  const last = item({ topic: 'football', title: 'Resultado: Barça 2-1 City', extra: { kind: 'last' }, publishedAt: hoursAgo(15) });
  const [football] = selectSections([], [next, last], profile, { aiUsed: true });
  assert.deepEqual(football.matches.map((m) => m.extra.kind), ['last', 'next']);
});

test('compose: header, escaped links, reasons, publisher and failed sources', () => {
  const sections = selectSections(
    [scored({ topic: 'ai', score: 9, titleEs: 'GPT-6 <ya> & más', url: 'https://x.test/a?b=1&c="2"', reason: 'Lanzamiento grande', publisher: 'OpenAI' })],
    [],
    profile,
    { aiUsed: true },
  );
  const [message, ...rest] = composeBriefing(sections, { now: NOW, timeZone: 'Europe/Madrid', name: 'JP', failedSources: ['sport'] });
  assert.equal(rest.length, 0);
  assert.match(message, /^🎩 <b>Buenas tardes, JP\.<\/b> Tu noticiero del miércoles 9 de diciembre\./);
  assert.match(message, /🤖 <b>IA<\/b>\n• <a href="https:\/\/x\.test\/a\?b=1&amp;c=&quot;2&quot;">GPT-6 &lt;ya&gt; &amp; más<\/a> <i>\(OpenAI\)<\/i>\n   ↳ Lanzamiento grande/);
  assert.match(message, /⚠️ <b>Fuentes con problemas:<\/b> sport$/);
});

test('compose: empty day and no-AI notice', () => {
  const [message] = composeBriefing([], { now: NOW, timeZone: 'Europe/Madrid', noAiReason: 'cuota agotada' });
  assert.match(message, /Hoy sin IA \(cuota agotada\)/);
  assert.match(message, /Hoy no hay nada que pase tus filtros/);
});

test('long briefings split between entries, each message under the limit', () => {
  const many = Array.from({ length: 60 }, () => `• <a href="https://news.google.com/rss/articles/${'x'.repeat(300)}">${'Titular largo '.repeat(6)}</a>\n   ↳ ${'motivo '.repeat(8)}`);
  const messages = splitMessages(['Cabecera', ...many]);
  assert.ok(messages.length > 1);
  for (const m of messages) assert.ok(visibleLength(m) <= 4000);
  assert.equal(messages.join('\n\n').split('• ').length - 1, 60); // nothing lost
});

test('visibleLength ignores tags and counts entities as one character', () => {
  assert.equal(visibleLength('<a href="https://very.long/url">Hola &amp; adiós</a>'), 'Hola & adiós'.length);
  assert.equal(escapeHtml('<b>&'), '&lt;b&gt;&amp;');
});

test('the line under each headline follows the topic detail setting', () => {
  const base = { aiUsed: true };
  const withDetail = (detail) => ({ ...profile, topics: { ai: { ...profile.topics.ai, detail } } });
  const entry = scored({ topic: 'ai', score: 9, titleEs: 'T', reason: 'Motivo', summaryEs: 'Resumen claro: sale hoy, gratis y con nuevas funciones.' });
  const render = (detail) => composeBriefing(selectSections([entry], [], withDetail(detail), base), { now: NOW, timeZone: 'Europe/Madrid' })[0];
  assert.match(render('summary'), /<\/a> <i>\(.+\)<\/i>\n   Resumen claro: sale hoy, gratis y con nuevas funciones\./);
  assert.match(render('reason'), /\n   ↳ Motivo/);
  assert.doesNotMatch(render('none'), /Motivo|Resumen/);
  // summary topic without a summary falls back to the reason
  const noSummary = scored({ topic: 'ai', score: 9, reason: 'Motivo', summaryEs: '' });
  assert.match(composeBriefing(selectSections([noSummary], [], withDetail('summary'), base), { now: NOW, timeZone: 'Europe/Madrid' })[0], /↳ Motivo/);
});

test('a summary that only repeats the headline is left out', () => {
  const summaryProfile = { ...profile, topics: { ai: { ...profile.topics.ai, detail: 'summary' } } };
  const entry = scored({ topic: 'ai', score: 9, titleEs: 'Meta se cae en todo el mundo', reason: '', summaryEs: 'Meta se ha caído en todo el mundo.' });
  const [message] = composeBriefing(selectSections([entry], [], summaryProfile, { aiUsed: true }), { now: NOW, timeZone: 'Europe/Madrid' });
  assert.match(message, /Meta se cae en todo el mundo/);
  assert.doesNotMatch(message, /ha caído/);
});

test('entities from feeds or model replies are shown as characters, never literally', () => {
  const entry = scored({ topic: 'ai', score: 9, titleEs: 'Raphinha: &#34;Fantástico&#34; & más', summaryEs: 'Versión &#39;Lithium&#39; <b>ya</b> disponible hoy para todos los usuarios', publisher: 'A &amp; B' });
  const withSummary = { ...profile, topics: { ai: { ...profile.topics.ai, detail: 'summary' } } };
  const [message] = composeBriefing(selectSections([entry], [], withSummary, { aiUsed: true }), { now: NOW, timeZone: 'Europe/Madrid' });
  assert.match(message, />Raphinha: "Fantástico" &amp; más<\/a> <i>\(A &amp; B\)<\/i>/);
  assert.match(message, /Versión 'Lithium' &lt;b&gt;ya&lt;\/b&gt;/);
});

test('double-encoded entities are decoded too', () => {
  const entry = scored({ topic: 'ai', score: 9, titleEs: 'Agentes &amp;#34;Minis&amp;#34;' });
  const [message] = composeBriefing(selectSections([entry], [], profile, { aiUsed: true }), { now: NOW, timeZone: 'Europe/Madrid' });
  assert.match(message, />Agentes "Minis"<\/a>/);
});

test('selection drops excluded items, also pooled ones scored before the list changed', () => {
  const custom = { ...profile, topics: { ...profile.topics, football: { ...profile.topics.football, exclude: ['baloncesto'] } } };
  const items = [
    scored({ topic: 'football', score: 8, tags: ['fichaje'], title: 'Dain Dainja confirma su fichaje', titleEs: 'Dain Dainja confirma su fichaje por el Barcelona de baloncesto' }),
    scored({ topic: 'football', score: 7, title: 'El Barça golea al Málaga' }),
  ];
  const [football] = selectSections(items, [], custom, { aiUsed: true });
  assert.deepEqual(football.items.map((i) => i.title), ['El Barça golea al Málaga']);
});
