import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickSections, MAX_ROUNDS } from '../src/pipeline/pick.js';
import { profile, candidate, fakeLlm } from './helpers/fixtures.js';

const env = { GEMINI_API_KEY: 'k' };
const scored = (title, score, extra = {}) => ({ ...candidate({ topic: 'ai', title, ...extra }), aiScore: score, score, titleEs: title, reason: '', summaryEs: '', tags: [] });
const told = [{ title: 'Sale Model X', topic: 'ai' }];

/** The N lines of a check, as { id, title }. */
const asked = (body) =>
  body.messages[1].content
    .split('Para enviar ahora:\n')[1]
    .split('\n')
    .map((l) => ({ id: l.split(':')[0], title: l.slice(l.indexOf(':') + 2) }));
/** Says that every headline naming Model X retells the first told story. */
const verifier = (body) => ({ items: asked(body).map(({ id, title }) => ({ id, same_as: title.includes('Model X') ? 'Y1' : null })) });

const pick = (items, impl, over = {}) => pickSections(items, [], profile, told, ['primary'], { env, fetchImpl: impl, sleepImpl: async () => {}, ...over });
const titles = (sections) => sections.flatMap((s) => s.items.map((i) => i.title));

test('pick: when the best ones were already told, the next ones take their place', async () => {
  const items = [scored('Model X ya está aquí', 10), scored('Llega Model X', 9), scored('Model X, a prueba', 8.5), scored('Otra herramienta', 8), scored('Otro modelo', 7), scored('Poca cosa', 6)];
  const { impl, calls } = fakeLlm(verifier);
  const { sections, retold, errors } = await pick(items, impl);
  assert.deepEqual(titles(sections), ['Otra herramienta', 'Otro modelo']);
  assert.equal(retold.size, 3);
  assert.deepEqual(errors, []);
  // The second round asks about the replacements and some reserves, never twice about the same.
  assert.deepEqual(calls.map((c) => asked(c.body).map((n) => n.title)), [
    ['Model X ya está aquí', 'Llega Model X'],
    ['Model X, a prueba', 'Otra herramienta', 'Otro modelo'],
  ]);
});

test('pick: a replacement is compared with what the briefing already keeps', async () => {
  const { impl, calls } = fakeLlm(verifier);
  await pick([scored('Uno', 9), scored('Llega Model X', 8), scored('Dos', 7)], impl);
  assert.match(calls[1].body.messages[1].content, /Y2: Uno/);
});

test('pick: nothing repeated means a single check', async () => {
  const { impl, calls } = fakeLlm(verifier);
  const { sections } = await pick([scored('Uno', 9), scored('Dos', 8), scored('Tres', 7)], impl);
  assert.deepEqual(titles(sections), ['Uno', 'Dos']);
  assert.equal(calls.length, 1);
});

test('pick: no replacement under the threshold, and the empty section goes away', async () => {
  const { impl } = fakeLlm(verifier);
  const { sections } = await pick([scored('Llega Model X', 9), scored('Poca cosa', 6.9)], impl);
  assert.deepEqual(sections, []);
});

test('pick: with the model down the first choice stays; replacements need their check', async () => {
  const items = [scored('Llega Model X', 9), scored('Uno', 8), scored('Model X, a prueba', 7)];
  const down = fakeLlm({}, { status: 400 });
  const all = await pick(items, down.impl);
  assert.deepEqual(titles(all.sections), ['Llega Model X', 'Uno']);
  assert.equal(all.errors.length, 1);

  const { impl } = fakeLlm((body, n) => (n === 1 ? verifier(body) : 'no json'));
  const half = await pick(items, impl);
  assert.deepEqual(titles(half.sections), ['Uno']);
  assert.equal(half.errors.length, 1);
});

test('pick: gives up after MAX_ROUNDS checks', async () => {
  const items = Array.from({ length: 80 }, (_, i) => scored(`Model X otra vez ${i}`, 8));
  const { impl, calls } = fakeLlm(verifier);
  const { sections } = await pick(items, impl);
  assert.equal(calls.length, MAX_ROUNDS);
  assert.deepEqual(sections, []);
});
