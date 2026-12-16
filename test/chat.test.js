import { test } from 'node:test';
import assert from 'node:assert/strict';
import { converse, rememberMessages, storiesFor, parsePreferences, serializePreferences } from '../src/chat.js';
import { getUpdates } from '../src/telegram.js';
import { systemPrompt } from '../src/pipeline/score.js';
import { emptyState } from '../src/state.js';
import { NOW, profile } from './helpers/fixtures.js';

const chatProfile = { ...profile, llm: { ...profile.llm, briefing: ['primary'] } };
const env = { GEMINI_API_KEY: 'k' };

/** A bot message that told two stories, as the state remembers it. */
const told = () =>
  rememberMessages(
    emptyState(),
    [{ id: 100, text: '<a href="https://lab.test/x">Lab lanza Model X</a>\n<a href="https://club.test/f">El Barça ficha a un central</a>' }],
    [
      { titleEs: 'Lab lanza Model X', title: 'Lab releases Model X', topic: 'ai', url: 'https://lab.test/x', summaryEs: 'Sale hoy.' },
      { titleEs: 'El Barça ficha a un central', topic: 'football', url: 'https://club.test/f' },
      { titleEs: 'No va en el mensaje', topic: 'ai', url: 'https://other.test/z' },
    ],
    'alert',
    NOW,
  );

const incoming = (text, extra = {}) => ({ updateId: 50, id: 7, text, date: NOW, replyTo: null, quote: null, replyText: null, ...extra });

/** Fake model: understands with `intents`, writes research answers. Records calls. */
function fakeModel(intents) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('news.google.com/rss/search')) {
      calls.push({ search: new URL(u).searchParams.get('q') });
      return new Response(`<rss><channel>
        <item><title>Model X review - Tech Daily</title><link>https://tech.test/review</link><pubDate>${NOW.toUTCString()}</pubDate><source url="https://tech.test">Tech Daily</source></item>
      </channel></rss>`);
    }
    if (u.includes('googleapis.com')) {
      const body = JSON.parse(init.body);
      const system = body.messages[0].content;
      calls.push({ llm: system.includes('Te paso artículos') ? 'research' : 'understand', body });
      const content = system.includes('Te paso artículos')
        ? { answer: 'Cuesta 20 euros al mes y llega a Europa en enero, según dos medios.', used: [0, 1] }
        : { items: intents };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
    }
    throw new Error(`unexpected ${u}`);
  };
  return { fetchImpl, calls };
}

const readImpl = async (item) => ({ text: `Texto largo del artículo de ${item.publisher ?? 'origen'}. `.repeat(20), from: 'page' });

async function run(messages, intents, { state = told(), preferences = [], failLlm = false } = {}) {
  const { fetchImpl, calls } = fakeModel(intents);
  const replies = [];
  const result = await converse({
    profile: chatProfile,
    state,
    preferences,
    now: NOW,
    readUpdates: async () => ({ messages, nextOffset: 51 }),
    reply: async (text, options) => { replies.push({ text, ...options }); return { messageId: 200 + replies.length }; },
    ctx: { env, sleepImpl: async () => {}, gapMs: 0, readImpl, fetchImpl: failLlm ? async () => new Response('{}', { status: 400 }) : fetchImpl },
  });
  return { result, replies, calls };
}

test('getUpdates keeps only text from the owner and acknowledges everything read', async () => {
  const fetchImpl = async (url) => {
    assert.match(String(url), /offset=10/);
    return new Response(JSON.stringify({ ok: true, result: [
      { update_id: 10, message: { message_id: 1, chat: { id: 123 }, date: 1765281600, text: ' explícamelo ', reply_to_message: { message_id: 100, text: 'x' }, quote: { text: 'Model X' } } },
      { update_id: 11, message: { message_id: 2, chat: { id: 999 }, date: 1765281600, text: 'soy un extraño' } },
      { update_id: 12, message: { message_id: 3, chat: { id: 123 }, date: 1765281600, sticker: {} } },
    ] }));
  };
  const { messages, nextOffset } = await getUpdates({ token: 't', chatId: '123', offset: 10, fetchImpl });
  assert.equal(nextOffset, 13);
  assert.deepEqual(messages.map((m) => [m.text, m.replyTo, m.quote]), [['explícamelo', 100, 'Model X']]);
});

test('a sent message remembers the stories whose link it carries', () => {
  const state = told();
  assert.deepEqual(state.messages['100'].items.map((i) => i.title), ['Lab lanza Model X', 'El Barça ficha a un central']);
  assert.equal(storiesFor(incoming('x', { replyTo: 100 }), state, NOW).length, 2);
  assert.equal(storiesFor(incoming('x'), state, NOW).length, 2); // no reply: the last day's stories
});

test('"explícamelo" on a story researches it and answers with sources, as a reply', async () => {
  const { result, replies, calls } = await run(
    [incoming('explícamelo', { replyTo: 100, quote: 'Model X' })],
    [{ id: 0, intent: 'explicar', item: 0, query: 'Lab Model X', query_en: 'Lab Model X launch' }],
  );
  assert.deepEqual(calls.filter((c) => c.search).map((c) => c.search), ['Lab Model X when:7d', 'Lab Model X launch when:7d']);
  const research = calls.find((c) => c.llm === 'research').body;
  assert.match(research.messages[0].content, /Ya le contaste esta noticia: "Lab lanza Model X", con este resumen: "Sale hoy."/);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].replyTo, 7);
  assert.match(replies[0].text, /💬 <b>Lab lanza Model X<\/b>\n\nCuesta 20 euros/);
  assert.match(replies[0].text, /Fuentes:<\/i> <a href="https:\/\/lab.test\/x">lab.test<\/a> · <a href="https:\/\/tech.test\/review">Tech Daily<\/a>/);
  assert.equal(result.state.telegram.offset, 51);
  assert.equal(result.state.messages['201'].kind, 'reply'); // a reply to the answer keeps the thread
  assert.equal(result.log[0].intent, 'explicar');
});

test('preferences, a pause and forgetting', async () => {
  const { result, replies } = await run(
    [incoming('menos de esto', { replyTo: 100 }), incoming('silencio 3 horas', { updateId: 51, id: 8 })],
    [
      { id: 0, intent: 'menos', item: 1, preference: 'No le interesan los fichajes de defensas', topic: 'football' },
      { id: 1, intent: 'silencio', hours: 3 },
    ],
  );
  assert.deepEqual(result.preferences.map((p) => [p.text, p.topic]), [['No le interesan los fichajes de defensas', 'football']]);
  assert.equal(result.state.muteUntil, new Date(NOW.getTime() + 3 * 3_600_000).toISOString());
  assert.match(replies[0].text, /Apuntado/);
  assert.match(replies[1].text, /sin avisos hasta el 2026-12-09 16:00/);

  const prefs = [{ at: 'a', text: 'Uno' }, { at: 'b', text: 'Dos' }];
  const { result: forgot } = await run([incoming('olvida la 2')], [{ id: 0, intent: 'olvidar', forget: 1 }], { preferences: prefs });
  assert.deepEqual(forgot.preferences.map((p) => p.text), ['Uno']);
  assert.deepEqual(parsePreferences(serializePreferences(forgot.preferences)), forgot.preferences);
});

test('without a model the messages stay in Telegram for the next run', async () => {
  const state = { ...told(), telegram: { offset: 40 } };
  const { result, replies } = await run([incoming('explícamelo')], [], { state, failLlm: true });
  assert.equal(replies.length, 0);
  assert.equal(result.state.telegram.offset, 40);
  assert.ok(result.errors.length > 0);
});

test('learned preferences reach the scoring prompt', () => {
  const prompt = systemPrompt(profile, new Set(['ai']), { preferences: ['Quiere más herramientas de IA para programar'] });
  assert.match(prompt, /te ha pedido por el chat[\s\S]*- Quiere más herramientas de IA para programar/);
});
