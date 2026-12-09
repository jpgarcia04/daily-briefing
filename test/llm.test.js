import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatJson, extractJson } from '../src/llm/client.js';
import { fakeLlm } from './helpers/fixtures.js';

const gemini = { api: 'gemini', model: 'm', timeout_seconds: 5 };

test('extractJson tolerates fences and surrounding text', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Aquí tienes: {"a":2} ¡listo!'), { a: 2 });
  assert.throws(() => extractJson('no json'), /not valid JSON/);
});

test('chatJson calls the right endpoint with the key and JSON mode', async () => {
  const { impl, calls } = fakeLlm({ ok: true });
  const result = await chatJson({ ...gemini, max_tokens: 1000, reasoning_effort: 'low' }, [{ role: 'user', content: 'hola' }], { env: { GEMINI_API_KEY: 'k' }, fetchImpl: impl });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(calls[0].body.max_tokens, 1000);
  assert.equal(calls[0].body.reasoning_effort, 'low');
  assert.match(calls[0].url, /generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions$/);
  assert.equal(calls[0].headers.Authorization, 'Bearer k');
  assert.deepEqual(calls[0].body.response_format, { type: 'json_object' });
});

test('chatJson reports a missing key without calling the API', async () => {
  const { impl, calls } = fakeLlm({});
  await assert.rejects(chatJson({ ...gemini, api: 'groq' }, [], { env: {}, fetchImpl: impl }), /Missing GROQ_API_KEY/);
  assert.equal(calls.length, 0);
});

test('chatJson surfaces API errors without the key', async () => {
  const { impl, calls } = fakeLlm({}, { status: 429 });
  const waits = [];
  const error = await chatJson(gemini, [], { env: { GEMINI_API_KEY: 'super-secret' }, fetchImpl: impl, sleepImpl: async (ms) => waits.push(ms) }).catch((e) => e);
  assert.match(error.message, /HTTP 429: quota exceeded/);
  assert.equal(calls.length, 2); // one retry
  assert.deepEqual(waits, [15000]);
  assert.doesNotMatch(error.message, /super-secret/);
});

test('chatJson retries once after an overloaded model and then succeeds', async () => {
  let n = 0;
  const fetchImpl = async () =>
    ++n === 1
      ? new Response('{"error":{"message":"high demand"}}', { status: 503, headers: { 'Retry-After': '2' } })
      : new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":1}' }, finish_reason: 'stop' }] }));
  const waits = [];
  const result = await chatJson(gemini, [], { env: { GEMINI_API_KEY: 'k' }, fetchImpl, sleepImpl: async (ms) => waits.push(ms) });
  assert.deepEqual(result, { data: { ok: 1 }, finishReason: 'stop' });
  assert.deepEqual(waits, [2000]);
});

test('a truncated reply says why, without the content', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[{"id":0,"sco' }, finish_reason: 'length' }] }));
  await assert.rejects(
    chatJson(gemini, [], { env: { GEMINI_API_KEY: 'k' }, fetchImpl }),
    /not valid JSON \(finish_reason: length, 22 chars\)/,
  );
});

test('extractJson rescues the valid entries of a reply with one broken entry', () => {
  const broken = '{"items":[{"id":0,"score":3},{"id":1,"score":8,"title_es":"Dice "hola" mal"},{"id":2,"score":7,"tags":["lanzamiento"]}]}';
  const reply = extractJson(broken, 'stop');
  assert.deepEqual(reply.items.map((i) => i.id), [0, 2]);
  assert.throws(() => extractJson('nada de json', 'stop'), /not valid JSON \(finish_reason: stop, 12 chars\)/);
});
