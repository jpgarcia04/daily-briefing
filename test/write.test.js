import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeSummaries, writeSystemPrompt, batchByChars, TEXT_PER_ITEM } from '../src/pipeline/write.js';
import { profile, candidate, fakeLlm } from './helpers/fixtures.js';

const env = { GEMINI_API_KEY: 'g', GROQ_API_KEY: 'q' };

const withDetails = {
  ...profile,
  topics: {
    ...profile.topics,
    ai: { ...profile.topics.ai, detail: 'summary', summary_words: 70, read_article: true },
    football: { ...profile.topics.football, detail: 'summary', summary_words: 20, read_article: false },
    politics: { ...profile.topics.politics, detail: 'reason' },
  },
};

const scored = (overrides) => ({ aiScore: 8, score: 8, titleEs: 'Titular', reason: '', summaryEs: 'corto', tags: [], ...candidate(overrides) });
const section = (name, items) => ({ name, topic: withDetails.topics[name], matches: [], items });

/** Lines of the user prompt, parsed. */
const linesOf = (body) => body.messages[1].content.split('\n').slice(1).map((l) => JSON.parse(l));

test('prompt gives each topic its length and interest, and asks not to invent', () => {
  const system = writeSystemPrompt(withDetails, new Set(['ai', 'football']));
  assert.match(system, /- ai \(IA\), 70 palabras como mucho\. Le interesa: Solo lanzamientos\./);
  assert.match(system, /- football \(Fútbol\), 20 palabras como mucho/);
  assert.doesNotMatch(system, /politics/);
  assert.match(system, /No inventes nada/);
});

test('rewrites summaries of summary topics only, reading articles where allowed', async () => {
  const ai = scored({ topic: 'ai', summary: 'poco' });
  const foot = scored({ topic: 'football', summary: 'El Barça gana', content: 'Crónica completa del partido' });
  const pol = scored({ topic: 'politics' });
  const read = [];
  const readImpl = async (item) => {
    read.push(item.topic);
    return { text: 'Texto completo del artículo '.repeat(200), from: 'page' };
  };
  const { impl, calls } = fakeLlm((body) => ({ items: linesOf(body).map((l) => ({ id: l.id, summary_es: `Resumen largo ${l.tema}` })) }));

  const result = await writeSummaries([section('ai', [ai]), section('football', [foot]), section('politics', [pol])], withDetails, ['primary'], { env, fetchImpl: impl, readImpl });

  assert.deepEqual(read, ['ai']); // football has read_article: false
  assert.equal(calls.length, 1);
  const lines = linesOf(calls[0].body);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].texto.length, TEXT_PER_ITEM);
  assert.equal(lines[1].texto, 'Crónica completa del partido'); // feed content, no page
  assert.equal(ai.summaryEs, 'Resumen largo ai');
  assert.equal(foot.summaryEs, 'Resumen largo football');
  assert.equal(pol.summaryEs, 'corto');
  assert.deepEqual({ ...result, errors: undefined }, { items: 2, written: 2, dropped: 0, pagesRead: 1, blocked: 0, models: ['primary'], errors: undefined });
});

test('items the first model skips go to the next one; total failure keeps the short summary', async () => {
  const a = scored({ topic: 'ai' });
  const b = scored({ topic: 'ai' });
  const c = scored({ topic: 'ai' });
  const readImpl = async () => ({ text: 'texto', from: 'feed' });
  const { impl, calls } = fakeLlm((body) => {
    const lines = linesOf(body);
    if (body.model === 'gemini-test') return { items: [{ id: lines[0].id, summary_es: 'de gemini' }] };
    return { items: lines.map((l) => ({ id: l.id, summary_es: 'de groq' })) };
  });
  const result = await writeSummaries([section('ai', [a, b, c])], withDetails, ['primary', 'backup'], { env, fetchImpl: impl, readImpl, sleepImpl: async () => {} });
  assert.deepEqual([a.summaryEs, b.summaryEs, c.summaryEs], ['de gemini', 'de groq', 'de groq']);
  assert.deepEqual(result.models, ['primary', 'backup']);
  assert.equal(calls.length, 2); // backup batches 2 per call, and only 2 were left

  const d = scored({ topic: 'ai' });
  const down = fakeLlm({}, { status: 429 });
  const failed = await writeSummaries([section('ai', [d])], withDetails, ['primary'], { env, fetchImpl: down.impl, readImpl, sleepImpl: async () => {} });
  assert.equal(d.summaryEs, 'corto');
  assert.equal(failed.written, 0);
  assert.match(failed.errors[0], /primary \(gemini-test\): HTTP 429/);
});

test('a reply with no usable entry is an error, not a silent success', async () => {
  const a = scored({ topic: 'ai' });
  const { impl } = fakeLlm({ items: [{ id: 7, summary_es: 'id que no existe' }] });
  const result = await writeSummaries([section('ai', [a])], withDetails, ['primary'], { env, fetchImpl: impl, readImpl: async () => ({ text: '', from: 'feed' }) });
  assert.equal(result.written, 0);
  assert.match(result.errors[0], /wrote none of 1/);
});

test('batches respect the character budget and the item limit', () => {
  const piece = (id, chars) => ({ id, item: scored({}), text: 'x'.repeat(chars) });
  const provider = { max_items_per_call: 3, max_chars_per_call: 5000 };
  const sizes = batchByChars([piece(0, 2000), piece(1, 2000), piece(2, 2000), piece(3, 100), piece(4, 100), piece(5, 100), piece(6, 9000)], provider).map((b) => b.map((p) => p.id));
  assert.deepEqual(sizes, [[0, 1], [2, 3, 4], [5], [6]]);
});

test('nothing to summarise means no call at all', async () => {
  const { impl, calls } = fakeLlm({ items: [] });
  const result = await writeSummaries([section('politics', [scored({ topic: 'politics' })])], withDetails, ['primary'], { env, fetchImpl: impl });
  assert.equal(calls.length, 0);
  assert.equal(result.items, 0);
});

test('a story told twice among the chosen leaves one item, which inherits outlets and keys', async () => {
  const google = scored({ topic: 'ai', title: 'Google lanza Nano Banana 3', key: 'k-google', memberKeys: ['k-google'] });
  const deepmind = scored({ topic: 'ai', title: 'Nano Banana 3 ofrece control creativo', key: 'k-dm', memberKeys: ['k-dm', 'k-dm2'], sources: 2 });
  const other = scored({ topic: 'football', title: 'Otra historia' });
  const sections = [section('ai', [google, deepmind]), section('football', [other])];
  const { impl } = fakeLlm({ items: [
    { id: 0, summary_es: 'Modelo de imagen nuevo en Search.' },
    { id: 1, summary_es: '', same_as: 0 },
    { id: 2, summary_es: '' }, // the headline says it all
  ] });
  const result = await writeSummaries(sections, withDetails, ['primary'], { env, fetchImpl: impl, readImpl: async () => ({ text: 't', from: 'feed' }) });
  assert.equal(result.dropped, 1);
  assert.deepEqual(sections[0].items, [google]);
  assert.equal(google.sources, 3);
  assert.deepEqual(google.memberKeys.sort(), ['k-dm', 'k-dm2', 'k-google']);
  assert.equal(google.summaryEs, 'Modelo de imagen nuevo en Search.');
  assert.equal(other.summaryEs, ''); // no line rather than the headline in other words
});

test('same_as cycles or self links never drop anything', async () => {
  const a = scored({ topic: 'ai' });
  const b = scored({ topic: 'ai' });
  const sections = [section('ai', [a, b])];
  const { impl } = fakeLlm({ items: [{ id: 0, summary_es: 'x', same_as: 1 }, { id: 1, summary_es: 'y', same_as: 0 }] });
  const result = await writeSummaries(sections, withDetails, ['primary'], { env, fetchImpl: impl, readImpl: async () => ({ text: 't', from: 'feed' }) });
  assert.equal(result.dropped, 0);
  assert.equal(sections[0].items.length, 2);
});

test('chat adjustments reach the summary writer', () => {
  const system = writeSystemPrompt(profile, new Set(['ai']), ['En IA, dos frases como mucho']);
  assert.match(system, /Ajustes de redacción que JP te ha pedido[^\n]*\n- En IA, dos frases como mucho\n/);
  assert.doesNotMatch(writeSystemPrompt(profile, new Set(['ai'])), /Ajustes de redacción/);
});
