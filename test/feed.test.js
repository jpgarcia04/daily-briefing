import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed } from '../src/sources/feed.js';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>T</title><link>https://x.test</link><description>d</description>
  <item>
    <title>Model &amp; tools launched</title>
    <link>https://x.test/a</link>
    <pubDate>Tue, 08 Dec 2026 17:00:00 GMT</pubDate>
    <description><![CDATA[<p>Some <b>HTML</b> summary</p>]]></description>
  </item>
  <item>
    <title>Only guid</title>
    <guid>https://x.test/b</guid>
  </item>
  <item><title></title><link>https://x.test/no-title</link></item>
</channel></rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><id>urn:a</id><updated>2026-12-08T22:38:00Z</updated>
  <entry>
    <title type="html">Earshot</title>
    <link rel="self" href="https://x.test/self"/>
    <link rel="alternate" href="https://x.test/earshot"/>
    <id>urn:1</id><updated>2026-12-08T22:38:00Z</updated>
    <summary>Speech to text</summary>
  </entry>
</feed>`;

const RDF = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel><title>R</title></channel>
  <item><title>RDF item</title><link>https://x.test/rdf</link><dc:date>2026-12-01T10:00:00Z</dc:date></item>
</rdf:RDF>`;

test('parses RSS 2.0, decodes entities, strips HTML and drops untitled items', () => {
  const entries = parseFeed(RSS);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].title, 'Model & tools launched');
  assert.equal(entries[0].url, 'https://x.test/a');
  assert.equal(entries[0].summary, 'Some HTML summary');
  assert.equal(entries[0].publishedAt?.toISOString(), '2026-12-08T17:00:00.000Z');
  assert.equal(entries[1].url, 'https://x.test/b');
  assert.equal(entries[1].publishedAt, null);
});

test('parses Atom and prefers the alternate link', () => {
  const [entry] = parseFeed(ATOM);
  assert.equal(entry.title, 'Earshot');
  assert.equal(entry.url, 'https://x.test/earshot');
  assert.equal(entry.publishedAt?.toISOString(), '2026-12-08T22:38:00.000Z');
});

test('parses RSS 1.0 (RDF)', () => {
  const [entry] = parseFeed(RDF);
  assert.equal(entry.title, 'RDF item');
  assert.equal(entry.publishedAt?.toISOString(), '2026-12-01T10:00:00.000Z');
});

test('a single item is still returned as a list', () => {
  const xml = '<rss><channel><item><title>One</title><link>https://x.test/1</link></item></channel></rss>';
  assert.equal(parseFeed(xml).length, 1);
});

test('rejects documents that are not feeds', () => {
  assert.throws(() => parseFeed('<html><body>nope</body></html>'), /Not an RSS or Atom feed/);
});

test('keeps the full article text apart from the short summary', () => {
  const article = 'Párrafo del artículo completo con detalles. '.repeat(30);
  const xml = `<rss><channel><item><title>T</title><link>https://x.test/full</link>
    <description><![CDATA[<p>Entradilla &#8220;corta&#8221;</p>]]></description>
    <content:encoded><![CDATA[<p>${article}</p><script>no()</script>]]></content:encoded>
  </item><item><title>Solo entradilla</title><link>https://x.test/short</link><description>Breve</description></item></channel></rss>`;
  const [full, short] = parseFeed(xml);
  assert.equal(full.summary, 'Entradilla “corta”');
  assert.equal(full.content, article.trim());
  assert.equal(short.content, undefined);
});

test('counts the outlets of a Google News front-page story', () => {
  const xml = `<rss><channel><item><title>Cumbre - Medio</title><link>https://news.google.com/rss/articles/a</link>
    <description><![CDATA[<ol><li><a href="#">Cumbre</a> <font>El País</font></li><li><a href="#">Summit</a> <font>BBC</font></li><li><a href="#">Cumbre</a> <font>ABC</font></li></ol>]]></description>
  </item></channel></rss>`;
  assert.equal(parseFeed(xml)[0].related, 3);
});
