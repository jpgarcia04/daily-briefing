import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRobots, robotsAllows, extractArticle, jsonLdBody, readArticle, ENOUGH_TEXT } from '../src/pipeline/article.js';
import { item } from './helpers/fixtures.js';

// ---------- robots.txt ----------

test('robots: our own group wins over *, and groups can share rules', () => {
  const rules = parseRobots(`
User-agent: *
Disallow: /

User-agent: Googlebot
User-agent: daily-briefing
Disallow: /private/
`);
  assert.equal(robotsAllows(rules, '/news/x'), true);
  assert.equal(robotsAllows(rules, '/private/y'), false);
});

test('robots: * group applies when nobody names us; empty Disallow allows all', () => {
  assert.equal(robotsAllows(parseRobots('User-agent: *\nDisallow: /search\n'), '/search?q=1'), false);
  assert.equal(robotsAllows(parseRobots('User-agent: *\nDisallow: /search\n'), '/2026/12/09/x.html'), true);
  assert.equal(robotsAllows(parseRobots('User-agent: *\nDisallow:\n'), '/anything'), true);
  assert.equal(robotsAllows(parseRobots('User-agent: GPTBot\nDisallow: /\n'), '/anything'), true);
});

test('robots: longest match wins, Allow wins a tie, wildcards and $ work', () => {
  const rules = parseRobots(`
User-agent: *
Disallow: /blog/
Allow: /blog/public/
Disallow: /*.pdf$
Disallow: /tie
Allow: /tie
`);
  assert.equal(robotsAllows(rules, '/blog/secret'), false);
  assert.equal(robotsAllows(rules, '/blog/public/post'), true);
  assert.equal(robotsAllows(rules, '/files/a.pdf'), false);
  assert.equal(robotsAllows(rules, '/files/a.pdf?x=1'), true);
  assert.equal(robotsAllows(rules, '/tie'), true);
});

// ---------- extraction ----------

const para = (n) => `<p>${`Frase número ${n} del artículo con bastante texto para contar. `.repeat(3)}</p>`;

test('extract: JSON-LD articleBody first, even inside @graph', () => {
  const body = 'Cuerpo completo de la noticia. '.repeat(20);
  const html = `<script type="application/ld+json">{"@graph":[{"@type":"WebPage"},{"@type":"NewsArticle","articleBody":${JSON.stringify(body)}}]}</script><p>otra cosa</p>`;
  assert.equal(jsonLdBody(html), body.trim());
  assert.equal(extractArticle(html), body.trim());
});

test('extract: paragraphs of the richest <article>, without nav, captions or scripts', () => {
  const html = `<html><body>
    <nav><p>${'Menú de navegación con muchos enlaces y cosas. '.repeat(3)}</p></nav>
    <article><h1>Titular</h1>${para(1)}<figure><p>${'Pie de foto largo que no debería salir nunca. '.repeat(2)}</p></figure>${para(2)}<script>var x = "<p>no</p>";</script></article>
    <aside><article>${para(9)}</article></aside>
    <p>Corto.</p>
  </body></html>`;
  const text = extractArticle(html);
  assert.match(text, /Frase número 1/);
  assert.match(text, /Frase número 2/);
  assert.doesNotMatch(text, /Menú|Pie de foto|var x|número 9/);
});

test('extract: falls back to the meta description', () => {
  const html = '<head><meta property="og:description" content="Resumen &amp; contexto de la página."></head><body><p>Corto.</p></body>';
  assert.equal(extractArticle(html), 'Resumen & contexto de la página.');
});

// ---------- readArticle ----------

function fakeSite({ robots = 'User-agent: *\nDisallow: /private/\n', robotsStatus = 200, pageStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith('/robots.txt')) return new Response(robots, { status: robotsStatus });
    if (pageStatus !== 200) return new Response('no', { status: pageStatus });
    return new Response(`<article>${para(1)}${para(2)}${para(3)}</article>`);
  };
  return { fetchImpl, calls };
}

test('read: enough feed text, an unresolved Google News link or GitHub never open the page', async () => {
  const { fetchImpl, calls } = fakeSite();
  const full = await readArticle(item({ content: 'x'.repeat(ENOUGH_TEXT) }), { fetchImpl });
  assert.equal(full.from, 'feed');
  const resolveImpl = async () => null;
  const gnews = await readArticle(item({ url: 'https://news.google.com/rss/articles/abc', summary: 'poco' }), { fetchImpl, resolveImpl });
  assert.deepEqual(gnews, { text: 'poco', from: 'feed' });
  const gh = await readArticle(item({ url: 'https://github.com/nodejs/node/releases/tag/v26.0.0' }), { fetchImpl });
  assert.equal(gh.from, 'feed');
  assert.equal(calls.length, 0);
});

test('read: opens the page when robots.txt allows it, once per site', async () => {
  const { fetchImpl, calls } = fakeSite();
  const robots = new Map();
  const a = await readArticle(item({ url: 'https://blog.test/a', summary: 'poco' }), { fetchImpl, robots });
  const b = await readArticle(item({ url: 'https://blog.test/b', summary: 'poco' }), { fetchImpl, robots });
  assert.equal(a.from, 'page');
  assert.match(a.text, /Frase número 3/);
  assert.equal(b.from, 'page');
  assert.equal(calls.filter((u) => u.endsWith('robots.txt')).length, 1);
});

test('read: robots.txt disallow, 5xx robots or a failing page keep the feed text', async () => {
  const blocked = fakeSite();
  const r1 = await readArticle(item({ url: 'https://blog.test/private/x', summary: 'poco' }), { fetchImpl: blocked.fetchImpl });
  assert.deepEqual(r1, { text: 'poco', from: 'blocked' });
  assert.equal(blocked.calls.length, 1); // only robots.txt

  const down = fakeSite({ robotsStatus: 503 });
  assert.equal((await readArticle(item({ url: 'https://down.test/x' }), { fetchImpl: down.fetchImpl })).from, 'blocked');

  const missing = fakeSite({ robotsStatus: 404 });
  assert.equal((await readArticle(item({ url: 'https://open.test/x' }), { fetchImpl: missing.fetchImpl })).from, 'page');

  const paywall = fakeSite({ pageStatus: 403 });
  assert.deepEqual(await readArticle(item({ url: 'https://pay.test/x', summary: 'poco' }), { fetchImpl: paywall.fetchImpl }), { text: 'poco', from: 'feed' });
});

test('read: a Google News link is followed to the publisher page and read there', async () => {
  const { fetchImpl, calls } = fakeSite();
  const seen = [];
  const resolveImpl = async (url) => (seen.push(url), 'https://blog.test/real');
  const r = await readArticle(item({ url: 'https://news.google.com/rss/articles/abc?oc=5' }), { fetchImpl, resolveImpl });
  assert.equal(r.from, 'page');
  assert.match(r.text, /Frase número 2/);
  assert.deepEqual(seen, ['https://news.google.com/rss/articles/abc?oc=5']);
  assert.ok(calls.includes('https://blog.test/real'));
});
