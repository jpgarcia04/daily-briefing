import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreCandidates, parseReply, bonus, systemPrompt, userPrompt, representativeOf, applyReply, knownFor, batchForScoring, KNOWN_SHARE } from '../src/pipeline/score.js';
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
  const line = JSON.parse(userPrompt([c], profile).split('\n')[1]);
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
  assert.deepEqual(result, { items: [], model: null, errors: [], merged: 0, scoredKeys: [] });
});

test('low scores may come without title or reason: the original title is kept', async () => {
  const items = [candidate({ title: 'Original' })];
  const { impl } = fakeLlm({ items: [{ id: 0, score: 3 }] });
  const result = await scoreCandidates(items, profile, ['primary'], { env, fetchImpl: impl });
  assert.equal(result.items[0].titleEs, 'Original');
  assert.equal(result.items[0].score, 3);
});

// ---------- same story, several headlines ----------

test('same_as folds duplicates into the representative, which inherits outlets', async () => {
  const items = [
    candidate({ topic: 'football', title: 'El Barça gana al City' }),
    candidate({ topic: 'football', title: 'Barça 2-1 City con goles de Fermín y Raphinha', sources: 2 }),
    candidate({ topic: 'football', title: 'Las cábalas del Barça tras ganar al City' }),
    candidate({ topic: 'ai', title: 'Otra cosa' }),
  ];
  const { impl } = fakeLlm({ items: [
    { id: 0, score: 7, same_as: 1 },
    { id: 1, score: 7, title_es: 'Barça 2-1 City' },
    { id: 2, score: 6, same_as: 1 },
    { id: 3, score: 2 },
  ] });
  const result = await scoreCandidates(items, profile, ['primary'], { env, fetchImpl: impl });
  assert.equal(result.merged, 2);
  const barca = result.items.find((i) => i.titleEs === 'Barça 2-1 City');
  assert.equal(barca.sources, 4); // 1 + 2 + 1 outlets
  assert.equal(barca.score, 8); // 7 + 1 for 3+ outlets
  assert.equal(result.items.length, 2);
});

test('duplicates can cross topics (same launch in AI and Dev)', () => {
  const batch = [candidate({ topic: 'ai', official: true }), candidate({ topic: 'dev' })];
  const byId = parseReply({ items: [{ id: 0, score: 9, title_es: 'Lanzamiento' }, { id: 1, score: 8, same_as: 0 }] }, 2);
  const scored = applyReply(batch, byId);
  assert.equal(scored.length, 1);
  assert.equal(scored[0].topic, 'ai');
});

test('broken same_as links and cycles never lose items', () => {
  const byId = parseReply({ items: [
    { id: 0, score: 5, same_as: 1 },
    { id: 1, score: 5, same_as: 0 }, // cycle
    { id: 2, score: 5, same_as: 2 }, // points to itself
    { id: 3, score: 5, same_as: 99 }, // out of range
  ] }, 4);
  assert.equal(byId.get(2).same_as, null);
  assert.equal(byId.get(3).same_as, null);
  assert.equal(representativeOf(0, byId), 0);
  assert.equal(representativeOf(1, byId), 1);
});

test('chains resolve to the final representative', () => {
  const byId = parseReply({ items: [{ id: 0, score: 5, same_as: 1 }, { id: 1, score: 5, same_as: 2 }, { id: 2, score: 8 }] }, 3);
  assert.equal(representativeOf(0, byId), 2);
});

// ---------- detail per topic ----------

const detailed = parseProfileWithDetails();
function parseProfileWithDetails() {
  return {
    ...profile,
    topics: {
      ...profile.topics,
      ai: { ...profile.topics.ai, detail: 'summary' },
      football: { ...profile.topics.football, detail: 'none' },
    },
  };
}

test('summary topics ask for summary_es and get a longer excerpt', () => {
  const system = systemPrompt(detailed, new Set(['ai', 'football']));
  assert.match(system, /summary_es \(solo temas ai\)/);
  assert.doesNotMatch(system, /reason \(solo temas/); // no topic uses reason here
  const long = 'x'.repeat(600);
  const [, aiLine, footLine] = userPrompt([candidate({ topic: 'ai', summary: long }), candidate({ topic: 'football', summary: long })], detailed).split('\n');
  assert.equal(JSON.parse(aiLine).resumen.length, 450);
  assert.equal(JSON.parse(footLine).resumen.length, 200);
});

test('matches already shown are given to the model as context', () => {
  const system = systemPrompt(profile, new Set(['football']), { matches: ['Resultado: Barça 2-1 Man City · Champions League'] });
  assert.match(system, /- Resultado: Barça 2-1 Man City/);
  assert.match(system, /quédate como mucho con UNA: la que más aporte/);
  assert.doesNotMatch(systemPrompt(profile, new Set(['football'])), /ya salen en el noticiero/);
});

test('summary_es is kept on scored items', async () => {
  const { impl } = fakeLlm({ items: [{ id: 0, score: 8, title_es: 'T', summary_es: 'Qué es y para qué sirve.' }] });
  const result = await scoreCandidates([candidate({ topic: 'ai' })], detailed, ['primary'], { env, fetchImpl: impl });
  assert.equal(result.items[0].summaryEs, 'Qué es y para qué sirve.');
});

// ---------- limits of small providers (Groq: 8K tokens per minute) ----------

test('knownFor keeps the newest stories of the batch topics that fit, oldest first', () => {
  const known = [
    { title: 'IA vieja', topic: 'ai' },
    'Sin tema',
    { title: 'Fútbol', topic: 'football' },
    { title: 'IA nueva', topic: 'ai' },
  ];
  assert.deepEqual(knownFor(known, new Set(['ai']), 1000), ['IA vieja', 'Sin tema', 'IA nueva']);
  assert.deepEqual(knownFor(known, new Set(['ai']), 'IA nueva'.length + 3), ['IA nueva']);
  assert.deepEqual(knownFor(known, new Set(['politics']), 1000), ['Sin tema']);
});

test('a call never carries more known stories than its share of the budget', async () => {
  const small = { ...profile, llm: { ...profile.llm, providers: { ...profile.llm.providers, primary: { ...profile.llm.providers.primary, max_chars_per_call: 6000 } } } };
  const known = Array.from({ length: 400 }, (_, i) => ({ title: `Historia ya contada número ${i} con un titular largo`, topic: 'ai' }));
  const { impl, calls } = fakeLlm(answerAll(5));
  await scoreCandidates([candidate(), candidate()], small, ['primary'], { env, fetchImpl: impl, context: { known } });
  const listed = calls[0].body.messages[0].content.split('\n').filter((l) => l.startsWith('- Historia ya contada'));
  assert.ok(listed.length > 0 && listed.length * 50 <= 6000 * KNOWN_SHARE, `${listed.length} known stories`);
  assert.match(listed.at(-1), /número 399/); // the newest ones
});

test('batches respect the character budget and group candidates by topic', () => {
  const provider = { ...profile.llm.providers.primary, max_chars_per_call: 3500 };
  const items = [
    candidate({ topic: 'ai', summary: 'x'.repeat(400) }),
    candidate({ topic: 'football', summary: 'y'.repeat(400) }),
    candidate({ topic: 'ai', summary: 'z'.repeat(400) }),
    candidate({ topic: 'football' }),
  ];
  const batches = batchForScoring(items, profile, provider);
  assert.ok(batches.length >= 2);
  assert.deepEqual(batches.flat().map((c) => c.topic), ['football', 'football', 'ai', 'ai']);
  for (const batch of batches) {
    const topics = new Set(batch.map((c) => c.topic));
    const size = systemPrompt(profile, topics).length + Math.floor(3500 * KNOWN_SHARE) + userPrompt(batch, profile).length;
    assert.ok(batch.length === 1 || size <= 3500, `batch of ${batch.length} is ${size} chars`);
  }
});

test('a provider failing midway keeps the batches it scored; the next one does the rest', async () => {
  const items = [candidate(), candidate(), candidate(), candidate()];
  const small = { ...profile, llm: { ...profile.llm, providers: { ...profile.llm.providers, primary: { ...profile.llm.providers.primary, max_items_per_call: 2 } } } };
  let geminiCalls = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).includes('googleapis') && ++geminiCalls > 1) return new Response('{}', { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answerAll(7)(body)) } }] }));
  };
  const result = await scoreCandidates(items, small, ['primary', 'backup'], { env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(geminiCalls, 2); // batch 1 ok, batch 2 failed
  assert.equal(result.model, 'primary+backup');
  assert.equal(result.items.filter((i) => i.aiScore != null).length, 4);
  assert.equal(result.scoredKeys.length, 4);
});

test('past the time budget the rest stays unscored and unread, for the next check', async () => {
  const items = [candidate(), candidate(), candidate()];
  let t = 0;
  const { impl, calls } = fakeLlm((body) => { t += 60_000; return answerAll(7)(body); });
  const result = await scoreCandidates(items, profile, ['backup'], { env, fetchImpl: impl, sleepImpl: async () => {}, clock: () => t, budgetMs: 30_000 });
  assert.equal(calls.length, 1); // backup takes 2 per call; the second call would start too late
  assert.equal(result.model, 'backup');
  assert.equal(result.scoredKeys.length, 2);
  assert.equal(result.items.filter((i) => i.aiScore == null).length, 1);
  assert.match(result.errors.at(-1), /tiempo agotado: 1 sin puntuar/);
});
