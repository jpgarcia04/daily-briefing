import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropRetold, toldFor, retoldUserPrompt } from '../src/pipeline/retold.js';
import { profile, candidate, fakeLlm } from './helpers/fixtures.js';

const env = { GEMINI_API_KEY: 'k', GROQ_API_KEY: 'k' };
const scored = (title, extra = {}) => ({ ...candidate({ topic: 'ai', title, ...extra }), memberKeys: undefined, aiScore: 9, score: 9, titleEs: title, reason: '', summaryEs: '', tags: [] });

test('retold: nothing to compare means no call', async () => {
  const { impl, calls } = fakeLlm({ items: [] });
  const one = [scored('Lab lanza Model X')];
  const r = await dropRetold(one, [{ title: 'Otra cosa de fútbol', topic: 'football' }], profile, ['primary'], { env, fetchImpl: impl });
  assert.equal(calls.length, 0);
  assert.equal(r.kept, one);
  assert.equal(r.model, null);
});

test('retold: drops what retells a told story and folds a twin into the first one', async () => {
  const items = [
    scored('Anthropic lanza Claude Conjectures y destina 100 millones', { url: 'https://bbc.test/1' }),
    scored('Lab lanza Model X', { url: 'https://lab.test/x' }),
    scored('Model X ya disponible para todos', { url: 'https://other.test/x' }),
  ];
  const told = [{ title: 'Anthropic lanza Claude Conjectures con $100M', original: 'Anthropic Launches Claude Conjectures', topic: 'ai' }];
  const { impl, calls } = fakeLlm({ items: [{ id: 'N1', same_as: 'Y1' }, { id: 'n2', same_as: null }, { id: 'N3', same_as: 'N2' }] });
  const r = await dropRetold(items, told, profile, ['primary'], { env, fetchImpl: impl });
  assert.equal(calls.length, 1);
  assert.deepEqual(r.kept.map((i) => i.url), ['https://lab.test/x']);
  assert.deepEqual(r.retold.map((x) => x.sameAs), ['Anthropic lanza Claude Conjectures con $100M', 'Lab lanza Model X']);
  assert.deepEqual(r.kept[0].memberKeys, ['https://lab.test/x', 'https://other.test/x']);
  assert.equal(r.kept[0].sources, 2);
  assert.equal(r.model, 'primary');
});

test('retold: ignores answers that point nowhere or forward', async () => {
  const items = [scored('Uno'), scored('Dos')];
  const { impl } = fakeLlm({ items: [{ id: 'N1', same_as: 'N2' }, { id: 'N2', same_as: 'Y9' }] });
  const r = await dropRetold(items, [{ title: 'Algo', topic: 'ai' }], profile, ['primary'], { env, fetchImpl: impl });
  assert.equal(r.kept.length, 2);
  assert.equal(r.retold.length, 0);
});

test('retold: falls to the next provider, and keeps everything if none answers', async () => {
  const items = [scored('Uno'), scored('Dos')];
  const { impl, calls } = fakeLlm((body) => (body.model === 'gemini-test' ? 'no json' : { items: [{ id: 'N2', same_as: 'N1' }] }));
  const r = await dropRetold(items, [], profile, ['primary', 'backup'], { env, fetchImpl: impl });
  assert.equal(calls.length, 2);
  assert.equal(r.model, 'backup');
  assert.equal(r.kept.length, 1);
  assert.equal(r.errors.length, 1);

  const down = fakeLlm({}, { status: 400 });
  const r2 = await dropRetold(items, [], profile, ['primary', 'backup'], { env, fetchImpl: down.impl, sleepImpl: async () => {} });
  assert.equal(r2.kept, items);
  assert.equal(r2.model, null);
  assert.equal(r2.errors.length, 2);
});

test('retold: only told stories of these topics, newest first within the budget', () => {
  const told = [
    { title: 'vieja', topic: 'ai' },
    { title: 'fútbol', topic: 'football' },
    { title: 'sin tema' },
    { title: 'nueva', topic: 'ai' },
  ];
  assert.deepEqual(toldFor(told, new Set(['ai']), 1000).map((t) => t.title), ['vieja', 'sin tema', 'nueva']);
  assert.deepEqual(toldFor(told, new Set(['ai']), 20).map((t) => t.title), ['nueva']);
  const text = retoldUserPrompt([{ ...scored('Original EN'), titleEs: 'Titular ES', summaryEs: 'Resumen' }], []);
  assert.match(text, /\(ninguna\)/);
  assert.match(text, /N1: Titular ES \| original: Original EN \| resumen: Resumen/);
});
