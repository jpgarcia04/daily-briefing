import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreCandidates, parseReply, bonus, systemPrompt, userPrompt } from '../src/pipeline/score.js';
import { profile, candidate, fakeLlm, batchSize } from './helpers/fixtures.js';

const env = { GEMINI_API_KEY: 'g', GROQ_API_KEY: 'q' };
const answerAll = (score = 8, tags = []) => (body) => ({
  items: Array.from({ length: batchSize(body) }, (_, id) => ({ id, score, title_es: `Titular ${id}`, reason: 'Motivo', tags })),
});

test('prompt includes only the topics in the batch and compact signals', () => {
  const c = candidate({ topic: 'ai', title: 'Big launch', sources: 3, official: true, extra: { points: 512 } });
  const system = systemPrompt(profile, new Set(['ai']));
  assert.match(system, /Solo lanzamientos/);
  assert.doesNotMatch(system, /Barça/);
  const line = JSON.parse(userPrompt([c]).split('\n')[1]);
  assert.deepEqual(line, { id: 0, tema: 'ai', titular: 'Big launch', medio: c.publisher, fuentes: 3, oficial: true, puntos_hn: 512 });
});

test('parseReply keeps valid entries, drops broken ones and unknown tags', () => {
  const reply = { items: [
    { id: 0, score: 8, title_es: 'A', reason: 'r', tags: ['lanzamiento', 'inventado'] },
    { id: 1, score: 'nueve' },
    { id: 7, score: 5, title_es: 'fuera de rango' },
    { id: 0, score: 1, title_es: 'duplicado' },
  ] };
  const byId = parseReply(reply, 2);
  assert.deepEqual([...byId.keys()], [0]);
  assert.deepEqual(byId.get(0).tags, ['lanzamiento']);
  assert.equal(parseReply('nonsense', 2).size, 0);
});

test('bonus rewards several outlets, official sources and HN points', () => {
  assert.equal(bonus(candidate({ sources: 3, official: true, extra: { points: 600 } })), 2.5);
  assert.equal(bonus(candidate({ sources: 1, extra: { points: 300 } })), 0.5);
  assert.equal(bonus(candidate({ sources: 2 })), 0);
});

test('scores with the first provider and caps the final score at 10', async () => {
  const items = [candidate({ official: true, sources: 4 }), candidate()];
  const { impl, calls } = fakeLlm(answerAll(9));
  const result = await scoreCandidates(items, profile, ['primary', 'backup'], { env, fetchImpl: impl });
  assert.equal(result.model, 'primary');
  assert.equal(calls.length, 1);
  assert.deepEqual(result.items.map((i) => i.score), [10, 9]);
  assert.equal(result.items[0].titleEs, 'Titular 0');
});

test('falls back to the next provider, which batches as configured', async () => {
  const items = [candidate(), candidate(), candidate()];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('googleapis')) return new Response('{"error":{"message":"overloaded"}}', { status: 503 });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answerAll(7)(body)) } }] }));
  };
  const sleeps = [];
  const result = await scoreCandidates(items, profile, ['primary', 'backup'], {
    env, fetchImpl, sleepImpl: async (ms) => sleeps.push(ms),
  });
  assert.equal(result.model, 'backup');
  assert.equal(result.items.length, 3);
  assert.deepEqual(sleeps, [15000, 1000]); // one retry on the 503, then 2 batches with a 1 s gap
  assert.match(result.errors[0], /primary \(gemini-test\): HTTP 503: overloaded/);
});

test('a model that skips most items counts as a failure', async () => {
  const items = [candidate(), candidate(), candidate()];
  const { impl } = fakeLlm({ items: [{ id: 0, score: 8, title_es: 'Solo uno' }] });
  const result = await scoreCandidates(items, profile, ['primary'], { env, fetchImpl: impl });
  assert.equal(result.model, null);
  assert.match(result.errors[0], /only 1 of 3/);
});

test('if every provider fails the candidates come back unscored', async () => {
  const items = [candidate()];
  const result = await scoreCandidates(items, profile, ['primary', 'backup'], { env: {}, fetchImpl: async () => { throw new Error('should not be called'); } });
  assert.equal(result.model, null);
  assert.equal(result.items[0].aiScore, null);
  assert.equal(result.errors.length, 2);
});

test('no candidates means no AI call', async () => {
  const result = await scoreCandidates([], profile, ['primary'], { env });
  assert.deepEqual(result, { items: [], model: null, errors: [] });
});

test('low scores may come without title or reason: the original title is kept', async () => {
  const items = [candidate({ title: 'Original' })];
  const { impl } = fakeLlm({ items: [{ id: 0, score: 3 }] });
  const result = await scoreCandidates(items, profile, ['primary'], { env, fetchImpl: impl });
  assert.equal(result.items[0].titleEs, 'Original');
  assert.equal(result.items[0].score, 3);
});
