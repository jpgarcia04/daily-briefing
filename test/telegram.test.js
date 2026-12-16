import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readTelegramConfig, sendMessage } from '../src/telegram.js';

test('readTelegramConfig lists every missing variable', () => {
  assert.throws(() => readTelegramConfig({}), /TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID/);
  assert.throws(() => readTelegramConfig({ TELEGRAM_BOT_TOKEN: 'x' }), /TELEGRAM_CHAT_ID/);
});

test('readTelegramConfig trims values', () => {
  const config = readTelegramConfig({ TELEGRAM_BOT_TOKEN: ' t ', TELEGRAM_CHAT_ID: ' 1\n' });
  assert.deepEqual(config, { token: 't', chatId: '1' });
});

test('sendMessage posts to the Bot API and returns the message id', async () => {
  /** @type {{ url: string, init: any } | undefined} */
  let call;
  const fetchImpl = async (url, init) => {
    call = { url, init };
    return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
  };
  const result = await sendMessage({ token: 'TOKEN', chatId: '123', text: 'hola', fetchImpl });
  assert.equal(result.messageId, 42);
  assert.equal(call?.url, 'https://api.telegram.org/botTOKEN/sendMessage');
  assert.deepEqual(JSON.parse(call?.init.body), {
    chat_id: '123',
    text: 'hola',
    disable_web_page_preview: true,
  });
});

test('sendMessage surfaces the Telegram error description', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), { status: 400 });
  await assert.rejects(
    sendMessage({ token: 't', chatId: '1', text: 'hola', fetchImpl }),
    /\(400\): Bad Request: chat not found/,
  );
});

test('sendMessage rejects empty and oversized messages', async () => {
  await assert.rejects(sendMessage({ token: 't', chatId: '1', text: '' }), /empty/);
  await assert.rejects(sendMessage({ token: 't', chatId: '1', text: 'a'.repeat(4097) }), /4096/);
});

test('HTML messages are measured as Telegram does: long link URLs do not count', async () => {
  const { sendMessage } = await import('../src/telegram.js');
  const link = `<a href="https://news.google.com/rss/articles/${'x'.repeat(300)}">Titular</a>`;
  const text = Array.from({ length: 20 }, () => link).join('\n'); // ~6.5K raw, ~160 visible
  const fetchImpl = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  assert.deepEqual(await sendMessage({ token: 't', chatId: 'c', text, parseMode: 'HTML', fetchImpl }), { messageId: 1 });
  await assert.rejects(sendMessage({ token: 't', chatId: 'c', text, fetchImpl }), /Telegram allows 4096/);
});

test('silent messages ask Telegram not to notify', async () => {
  const { sendMessage } = await import('../src/telegram.js');
  let body;
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }));
  };
  await sendMessage({ token: 't', chatId: 'c', text: 'hola', silent: true, fetchImpl });
  assert.equal(body.disable_notification, true);
  await sendMessage({ token: 't', chatId: 'c', text: 'hola', fetchImpl });
  assert.equal(body.disable_notification, undefined);
});

test('sendMessage retries a network error and a 429, but not a bad request', async () => {
  const ok = () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
  const sleeps = [];
  const sleepImpl = async (ms) => { sleeps.push(ms); };

  let n = 0;
  const flaky = async () => {
    n++;
    if (n === 1) throw new TypeError('fetch failed');
    if (n === 2) return new Response(JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 3 } }), { status: 429 });
    return ok();
  };
  assert.deepEqual(await sendMessage({ token: 't', chatId: 'c', text: 'hola', fetchImpl: flaky, sleepImpl }), { messageId: 7 });
  assert.equal(n, 3);
  assert.deepEqual(sleeps, [5000, 3000]);

  let bad = 0;
  const badRequest = async () => { bad++; return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 }); };
  await assert.rejects(sendMessage({ token: 't', chatId: 'c', text: 'hola', fetchImpl: badRequest, sleepImpl }), /\(400\)/);
  assert.equal(bad, 1);

  const down = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(sendMessage({ token: 't', chatId: 'c', text: 'hola', fetchImpl: down, sleepImpl }), /after 3 attempts: fetch failed/);
});
