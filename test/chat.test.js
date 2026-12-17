import { test } from 'node:test';
import assert from 'node:assert/strict';
import { converse, rememberMessages, storiesFor, parsePreferences, serializePreferences, addTurn, MAX_TASKS_PER_MESSAGE } from '../src/chat.js';
import { getUpdates } from '../src/telegram.js';
import { systemPrompt } from '../src/pipeline/score.js';
import { emptyState, prune, CHAT_TURNS } from '../src/state.js';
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
      const kind = system.includes('Quiere entender') ? 'concept' : system.includes('Te paso artículos') ? 'research' : 'understand';
      calls.push({ llm: kind, model: body.model, body });
      const content = kind === 'concept'
        ? { answer: 'Un modelo de lenguaje es un programa que predice la siguiente palabra.', used: [0] }
        : kind === 'research'
          ? { answer: 'Cuesta 20 euros al mes y llega a Europa en enero, según dos medios.', used: [0, 1] }
          : { items: intents };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
    }
    throw new Error(`unexpected ${u}`);
  };
  return { fetchImpl, calls };
}

const readImpl = async (item) => ({ text: `Texto largo del artículo de ${item.publisher ?? 'origen'}. `.repeat(20), from: 'page' });

async function run(messages, intents, { state = told(), preferences = [], failLlm = false, profile: p = chatProfile } = {}) {
  const { fetchImpl, calls } = fakeModel(intents);
  const replies = [];
  const result = await converse({
    profile: p,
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

test('"¿qué es esto?" explains the concept with the story\'s article, without searching', async () => {
  const profileWithAbout = { ...chatProfile, about: 'Estudia programación.' };
  const { replies, calls, result } = await run(
    [incoming('¿qué es un modelo de lenguaje?', { replyTo: 100 })],
    [{ id: 0, intent: 'concepto', item: 0, term: 'modelo de lenguaje', query: null }],
    { profile: profileWithAbout },
  );
  assert.equal(calls.filter((c) => c.search).length, 0); // known term: no Google News
  const prompt = calls.find((c) => c.llm === 'concept').body.messages[0].content;
  assert.match(prompt, /Sobre JP: Estudia programación\./);
  assert.match(prompt, /Le sale en esta noticia: "Lab lanza Model X"/);
  assert.match(prompt, /lo general puedes explicarlo con lo que sabes/);
  assert.match(replies[0].text, /^💡 <b>modelo de lenguaje<\/b>\n\nUn modelo de lenguaje es/);
  assert.match(replies[0].text, /Fuentes:<\/i> <a href="https:\/\/lab.test\/x">lab.test<\/a>$/);
  assert.equal(result.log[0].intent, 'concepto');
});

test('a very new term is searched before explaining; with no story and no search, own knowledge only', async () => {
  const { calls } = await run(
    [incoming('no entiendo qué es FooNet')],
    [{ id: 0, intent: 'concepto', term: 'FooNet', query: 'FooNet', query_en: 'FooNet AI' }],
  );
  assert.deepEqual(calls.filter((c) => c.search).map((c) => c.search), ['FooNet when:7d', 'FooNet AI when:7d']);

  const { calls: plain, replies } = await run([incoming('¿qué es una API?')], [{ id: 0, intent: 'concepto', term: 'API' }]);
  assert.equal(plain.filter((c) => c.search).length, 0);
  assert.match(plain.find((c) => c.llm === 'concept').body.messages[0].content, /No hay artículos: explícalo con lo que sabes/);
  assert.doesNotMatch(replies[0].text, /Fuentes/);
});

test('one message can ask for several things, each answered, at most a few', async () => {
  const { replies, result } = await run(
    [incoming('explícamelo y no me avises en 2 horas', { replyTo: 100 })],
    [
      { id: 0, intent: 'explicar', item: 0, query: 'Lab Model X' },
      { id: 0, intent: 'silencio', hours: 2 },
      ...Array.from({ length: 5 }, () => ({ id: 0, intent: 'estado' })),
    ],
  );
  assert.equal(replies.length, MAX_TASKS_PER_MESSAGE);
  assert.match(replies[0].text, /💬 <b>Lab lanza Model X/);
  assert.match(replies[1].text, /sin avisos hasta/);
  assert.ok(replies.every((r) => r.replyTo === 7));
  assert.deepEqual(result.log.map((l) => l.intent), ['explicar', 'silencio', 'estado']);
  assert.equal(result.state.telegram.offset, 51);
});

test('the chat remembers the conversation and the next run sees it', async () => {
  const { result } = await run([incoming('hola')], [{ id: 0, intent: 'charla', reply: 'Buenas, <señor> & compañía' }]);
  assert.deepEqual(result.state.chat.map((t) => [t.role, t.text]), [['user', 'hola'], ['alfred', 'Buenas, <señor> & compañía']]);

  const { calls } = await run([incoming('¿y eso?', { updateId: 52 })], [{ id: 0, intent: 'charla', reply: 'Nada' }], { state: result.state });
  const prompt = calls.find((c) => c.llm === 'understand').body.messages[0].content;
  assert.match(prompt, /Conversación reciente[\s\S]*JP: hola\nAlfred: Buenas, <señor> & compañía/);
});

test('chat memory keeps 48 hours and the last turns, trimmed', () => {
  let state = emptyState();
  const old = new Date(NOW.getTime() - 49 * 3_600_000);
  state = addTurn(state, 'user', 'viejo', old);
  for (let i = 0; i < CHAT_TURNS + 4; i++) state = addTurn(state, 'user', `m${i}`, NOW);
  state = addTurn(state, 'alfred', `<b>${'x'.repeat(900)}</b>`, NOW);
  const kept = prune(state, NOW).chat;
  assert.equal(kept.length, CHAT_TURNS);
  assert.ok(!kept.some((t) => t.text === 'viejo'));
  assert.ok(kept.at(-1).text.length <= 600 && !kept.at(-1).text.includes('<b>'));
});

test('the chat chain is used for Telegram answers when the profile has one', async () => {
  const withChat = { ...chatProfile, llm: { ...chatProfile.llm, chat: ['backup'] } };
  const { calls, result } = await run([incoming('hola')], [{ id: 0, intent: 'charla', reply: 'Hola' }], { profile: withChat });
  assert.equal(calls.find((c) => c.llm === 'understand'), undefined); // the Gemini model was not asked
  assert.match(result.errors.join(' '), /backup/);
});

test('"resúmenes más cortos" is saved as a writing adjustment and listed apart', async () => {
  const { result, replies } = await run(
    [incoming('los resúmenes de IA hazlos más cortos')],
    [{ id: 0, intent: 'ajuste', preference: 'En IA, resúmenes de 2 frases como mucho', topic: 'ai' }],
    { preferences: [{ at: 'a', text: 'Quiere más IA' }] },
  );
  assert.deepEqual(result.preferences.at(-1), { at: NOW.toISOString(), text: 'En IA, resúmenes de 2 frases como mucho', kind: 'ajuste', topic: 'ai' });
  assert.match(replies[0].text, /Apuntado para cuando redacte/);
  assert.deepEqual(parsePreferences(serializePreferences(result.preferences)), result.preferences);

  const { replies: listed } = await run([incoming('preferencias')], [{ id: 0, intent: 'preferencias' }], { preferences: result.preferences });
  assert.match(listed[0].text, /1\. Quiere más IA\n2\. ✍️ En IA, resúmenes/);
});
