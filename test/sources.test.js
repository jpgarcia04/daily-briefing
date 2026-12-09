import { test } from 'node:test';
import assert from 'node:assert/strict';
import { googleNewsUrl, stripPublisher, fetchGoogleNews } from '../src/sources/google-news.js';
import { fetchRss } from '../src/sources/rss.js';
import { fetchSource, NotImplementedError } from '../src/sources/index.js';
import { USER_AGENT } from '../src/http.js';

const xml = (items) => `<rss><channel>${items}</channel></rss>`;

/** Fake fetch that records the request and returns `body`. */
function fakeFetch(body, status = 200) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return new Response(body, { status });
  };
  return { impl, calls };
}

test('googleNewsUrl encodes query, window and locale', () => {
  const url = new URL(
    googleNewsUrl({ query: '"Málaga CF"', when: '1d', lang: 'es', country: 'ES' }),
  );
  assert.equal(url.origin + url.pathname, 'https://news.google.com/rss/search');
  assert.equal(url.searchParams.get('q'), '"Málaga CF" when:1d');
  assert.equal(url.searchParams.get('ceid'), 'ES:es');
});

test('googleNewsUrl builds front-page and section feeds per edition', () => {
  assert.equal(googleNewsUrl({ section: 'top', lang: 'es', country: 'ES' }), 'https://news.google.com/rss?hl=es&gl=ES&ceid=ES%3Aes');
  assert.equal(
    googleNewsUrl({ section: 'WORLD', lang: 'en', country: 'US' }),
    'https://news.google.com/rss/headlines/section/topic/WORLD?hl=en&gl=US&ceid=US%3Aen',
  );
});

test('stripPublisher only removes a matching suffix', () => {
  assert.equal(stripPublisher('Gana el Barça - SPORT', 'SPORT'), 'Gana el Barça');
  assert.equal(stripPublisher('Gana el Barça - SPORT', 'AS'), 'Gana el Barça - SPORT');
  assert.equal(stripPublisher('Sin medio', undefined), 'Sin medio');
});

test('fetchGoogleNews normalises items with publisher', async () => {
  const { impl } = fakeFetch(
    xml('<item><title>Gana el Barça - SPORT</title><link>https://news.google.com/x</link><source url="https://sport.es">SPORT</source></item>'),
  );
  const source = { id: 'g', type: 'google_news', topic: 'football', official: false, query: 'Barça', lang: 'es', country: 'ES' };
  const [item] = await fetchGoogleNews(source, { fetchImpl: impl, gapMs: 0 });
  assert.equal(item.title, 'Gana el Barça');
  assert.equal(item.publisher, 'SPORT');
  assert.equal(item.sourceId, 'g');
});

test('fetchRss sends a descriptive User-Agent and maps items', async () => {
  const { impl, calls } = fakeFetch(xml('<item><title>A</title><link>https://x.test/a</link></item>'));
  const source = { id: 'r', type: 'rss', topic: 'ai', official: true, url: 'https://x.test/feed' };
  const items = await fetchRss(source, { fetchImpl: impl });
  assert.equal(calls[0].init.headers['User-Agent'], USER_AGENT);
  assert.deepEqual(items.map((i) => [i.title, i.topic, i.official]), [['A', 'ai', true]]);
});

test('HTTP errors include the status', async () => {
  const { impl } = fakeFetch('Forbidden', 403);
  const source = { id: 'r', type: 'rss', topic: 'ai', official: false, url: 'https://x.test/feed' };
  await assert.rejects(fetchRss(source, { fetchImpl: impl }), /HTTP 403/);
});

test('unimplemented types raise NotImplementedError', () => {
  assert.throws(
    () => fetchSource({ id: 'x', type: 'carrier_pigeon', topic: 'dev' }),
    NotImplementedError,
  );
});

test('Google News requests run one at a time', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    return new Response(xml('<item><title>A</title><link>https://x.test/a</link></item>'));
  };
  const source = { id: 'g', type: 'google_news', topic: 't', official: false, query: 'q', lang: 'es', country: 'ES' };
  await Promise.all([1, 2, 3].map(() => fetchGoogleNews(source, { fetchImpl, gapMs: 0 })));
  assert.equal(maxInFlight, 1);
});

test('collectAll fills the outlet from the source name or the hostname', async () => {
  const { collectAll } = await import('../src/collect.js');
  const { impl } = fakeFetch(xml('<item><title>A</title><link>https://www.site.test/a</link></item>'));
  const [named, unnamed] = await collectAll(
    [
      { id: 'n', type: 'rss', topic: 'ai', official: false, enabled: true, url: 'https://x.test/1', name: 'Mundo Deportivo' },
      { id: 'u', type: 'rss', topic: 'ai', official: false, enabled: true, url: 'https://x.test/2' },
    ],
    { fetchImpl: impl },
  );
  assert.equal(named.items[0].publisher, 'Mundo Deportivo');
  assert.equal(unnamed.items[0].publisher, 'site.test');
});
