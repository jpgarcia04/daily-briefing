import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prefilter, groupDuplicates, canonicalUrl, titleTokens, jaccard, excludeMatcher, isExcluded, topicExcluders } from '../src/pipeline/filter.js';
import { NOW, hoursAgo, profile, item } from './helpers/fixtures.js';

const now = NOW.getTime();

test('titles that tell the same story are grouped, different ones are not', () => {
  const a = item({ title: 'OpenAI lanza GPT-6, su modelo más potente' });
  const b = item({ title: 'OpenAI lanza GPT-6: su modelo más potente hasta la fecha' });
  const c = item({ title: 'Google presenta Gemini 4 Hydrogen' });
  const groups = groupDuplicates([a, b, c]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].items.length, 2);
});

test('same URL groups even with different titles; topics never mix', () => {
  const a = item({ url: 'https://www.x.test/a/?utm_source=rss' });
  const b = item({ url: 'https://x.test/a' });
  const c = item({ url: 'https://x.test/a', topic: 'politics' });
  assert.equal(groupDuplicates([a, b, c]).length, 2);
  assert.equal(canonicalUrl('https://www.x.test/a/?utm_source=rss&id=3'), 'x.test/a?id=3');
});

test('tokenising ignores accents, punctuation and stopwords', () => {
  assert.deepEqual([...titleTokens('El Barça gana: ¡3-0 al Sevilla!')], ['barca', 'gana', 'sevilla']);
  assert.equal(jaccard(new Set(['a']), new Set()), 0);
});

test('prefilter drops old, undated, unknown-topic and already-sent items', () => {
  const fresh = item();
  const old = item({ publishedAt: hoursAgo(30) });
  const undated = item({ publishedAt: null });
  const unknown = item({ topic: 'cooking' });
  const sent = item();
  const { candidates } = prefilter([fresh, old, undated, unknown, sent], profile, {
    now,
    alreadySent: new Set([sent.url]),
  });
  assert.deepEqual(candidates.map((c) => c.url), [fresh.url]);
});

test('a group keeps the official, direct link and counts outlets', () => {
  const gnews = item({ title: 'Nvidia publica nuevo driver Game Ready', url: 'https://news.google.com/rss/articles/abc', publisher: 'Xataka' });
  const official = item({ title: 'Nvidia publica el nuevo driver Game Ready', official: true, publisher: 'NVIDIA' });
  const third = item({ title: 'Nuevo driver Game Ready de Nvidia publica', publisher: 'Genbeta' });
  const { candidates } = prefilter([gnews, official, third], profile, { now });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, official.url);
  assert.equal(candidates[0].sources, 3);
});

test('prefilter caps each topic, keeping the strongest signals', () => {
  const weak = item({ topic: 'politics', publishedAt: hoursAgo(20) });
  const strong = item({ topic: 'politics', official: true });
  const medium = item({ topic: 'politics' });
  const { candidates } = prefilter([weak, strong, medium], profile, { now });
  assert.deepEqual(candidates.map((c) => c.url), [strong.url, medium.url]); // cap 2
});

test('matches skip the AI: recent result and next week only', () => {
  const match = (kind, date) => item({ topic: 'football', url: '', key: `m-${kind}-${date.getTime()}`, publishedAt: date, extra: { kind } });
  const items = [
    match('last', hoursAgo(20)),
    match('last', hoursAgo(80)), // too old
    match('next', new Date(now + 3 * 86_400_000)),
    match('next', new Date(now + 10 * 86_400_000)), // too far
    match('live', NOW),
  ];
  const { matches, candidates } = prefilter(items, profile, { now });
  assert.equal(matches.length, 2);
  assert.equal(candidates.length, 0);
});

test('a match between two followed teams shows once', () => {
  const nextMatch = () => item({ topic: 'football', url: '', key: 'football-data:42:next', publishedAt: new Date(now + 3 * 86_400_000), extra: { kind: 'next' } });
  const { matches } = prefilter([nextMatch(), nextMatch()], profile, { now });
  assert.equal(matches.length, 1);
});

test('a group remembers every member key, so none of them comes back tomorrow', () => {
  const a = item({ title: 'Nvidia publica nuevo driver Game Ready', url: 'https://news.google.com/rss/articles/abc' });
  const b = item({ title: 'Nvidia publica el nuevo driver Game Ready' });
  const [c] = prefilter([a, b], profile, { now }).candidates;
  assert.deepEqual(c.memberKeys.sort(), [a.url, b.url].sort());
});

test('a Google News front-page cluster counts its outlets as sources', () => {
  const story = item({ topic: 'politics', url: 'https://news.google.com/rss/articles/x', extra: { related: 6 } });
  const [c] = prefilter([story], profile, { now }).candidates;
  assert.equal(c.sources, 6);
});

test('exclude: whole words, accents and case ignored, * for any letters', () => {
  const m = excludeMatcher(['baloncesto', '*basket', 'Liga Endesa', 'fútbol sala']);
  assert.equal(m('Dain Dainja se convierte en el nuevo pívot del Barça\n\npiratasdelbasket'), true);
  assert.equal(m('San Pablo Burgos - Barça: Nueva victoria amplia en Liga  Endesa (88-112)'), true);
  assert.equal(m('El BALONCESTO azulgrana'), true);
  assert.equal(m('El Barça de futbol sala gana'), true);
  assert.equal(m('El Barça gana 6-0 al Málaga'), false);
  assert.equal(m('Fútbol: el Barça ficha a un delantero'), false); // "fútbol" alone is not "fútbol sala"
  assert.equal(m('Baloncestos'), false); // whole words only
  assert.equal(excludeMatcher([])('baloncesto'), false);
});

test('prefilter drops items whose title or outlet hits the topic exclude list', () => {
  const custom = { ...profile, topics: { ...profile.topics, football: { ...profile.topics.football, exclude: ['*basket', 'Euroliga'] } } };
  const basket = item({ topic: 'football', title: 'Dain Dainja se convierte en el nuevo pívot del Barça', publisher: 'piratasdelbasket' });
  const euro = item({ topic: 'football', title: 'El Barça ficha al pívot que dominará la Euroliga' });
  const football = item({ topic: 'football', title: 'Fermín, a un gol de su récord realizador en el Barça', publisher: 'Mundo Deportivo' });
  const otherTopic = item({ topic: 'ai', title: 'Un modelo de IA entrena a un equipo de basket' }); // exclude is per topic
  const { candidates } = prefilter([basket, euro, football, otherTopic], custom, { now });
  assert.deepEqual(candidates.map((c) => c.url).sort(), [football.url, otherTopic.url].sort());
});

test('isExcluded also reads the AI Spanish title and summary of scored items', () => {
  const custom = { ...profile, topics: { ...profile.topics, football: { ...profile.topics.football, exclude: ['baloncesto'] } } };
  const excluders = topicExcluders(custom);
  const scored = item({ topic: 'football', title: 'Dain Dainja confirma su fichaje por el Barcelona', titleEs: 'Dain Dainja confirma su fichaje por el Barcelona de baloncesto' });
  assert.equal(isExcluded(scored, excluders), true);
  assert.equal(isExcluded({ ...scored, titleEs: 'El Barça golea al Málaga' }, excluders), false);
});
