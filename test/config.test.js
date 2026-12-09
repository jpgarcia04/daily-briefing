import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSources, loadSources } from '../src/config.js';

test('the example catalogue is valid', async () => {
  const sources = await loadSources('config/sources.example.yaml');
  assert.ok(sources.length > 10);
});

test('applies defaults', () => {
  const [s] = parseSources('sources:\n  - {id: a, type: google_news, topic: t, query: q}');
  assert.equal(s.enabled, true);
  assert.equal(s.official, false);
  assert.equal(s.lang, 'es');
  assert.equal(s.country, 'ES');
});

test('rejects duplicate ids', () => {
  const yaml = `sources:
  - {id: a, type: rss, topic: t, url: "https://x.test/1"}
  - {id: a, type: rss, topic: t, url: "https://x.test/2"}`;
  assert.throws(() => parseSources(yaml), /duplicate id "a"/);
});

test('rejects unknown types, bad URLs and unknown fields with the path', () => {
  assert.throws(() => parseSources('sources:\n  - {id: a, type: telepathy, topic: t}'), /sources\.0/);
  assert.throws(() => parseSources('sources:\n  - {id: a, type: rss, topic: t, url: nope}'), /sources\.0\.url/);
  assert.throws(
    () => parseSources('sources:\n  - {id: a, type: rss, topic: t, url: "https://x.test", urll: x}'),
    /Invalid sources config/,
  );
});

test('google_news takes a query or a section, never both or neither', () => {
  const [top] = parseSources('sources:\n  - {id: a, type: google_news, topic: t, section: top}');
  assert.equal(top.section, 'top');
  assert.throws(() => parseSources('sources:\n  - {id: a, type: google_news, topic: t}'), /either query or section/);
  assert.throws(() => parseSources('sources:\n  - {id: a, type: google_news, topic: t, query: q, section: WORLD}'), /either query or section/);
  assert.throws(() => parseSources('sources:\n  - {id: a, type: google_news, topic: t, section: GOSSIP}'), /section/);
});

test('the example profile is valid and covers every topic of the example catalogue', async () => {
  const { loadProfile, checkTopics } = await import('../src/config.js');
  const profile = await loadProfile('config/profile.example.yaml');
  checkTopics(profile, await loadSources('config/sources.example.yaml'));
  assert.equal(profile.topics.ai.summary_words, 70);
  for (const name of profile.llm.write ?? []) assert.ok(profile.llm.providers[name]);
});
