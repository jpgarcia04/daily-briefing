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
  const result = await chatJson(gemini, [{ role: 'user', content: 'hola' }], { env: { GEMINI_API_KEY: 'k' }, fetchImpl: impl });
  assert.deepEqual(result, { ok: true });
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
  const { impl } = fakeLlm({}, { status: 429 });
  const error = await chatJson(gemini, [], { env: { GEMINI_API_KEY: 'super-secret' }, fetchImpl: impl }).catch((e) => e);
  assert.match(error.message, /HTTP 429: quota exceeded/);
  assert.doesNotMatch(error.message, /super-secret/);
});
