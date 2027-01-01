import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProfile } from '../src/config.js';
import { dailyFact, learnSystemPrompt, learnWritePrompt, sample, pickField, CANDIDATES, ROUNDS } from '../src/pipeline/learn.js';
import { composeBriefing } from '../src/pipeline/compose.js';
import { emptyState, prune, recordLearned } from '../src/state.js';
import { rememberMessages } from '../src/chat.js';
import { NOW } from './helpers/fixtures.js';

const env = { GEMINI_API_KEY: 'g', GROQ_API_KEY: 'q' };
const base = `
name: Alex
about: Estudia programación.
topics:
  ai: { label: IA, max_items: 2, threshold: 7, interest: Lanzamientos. }
llm:
  briefing: [primary, backup]
  providers:
    primary: { api: gemini, model: gemini-test }
    backup: { api: groq, model: groq-test }
`;
const profile = parseProfile(`${base}learn: { avoid: [política], source: categories }\n`);
const ideasProfile = parseProfile(`${base}learn: { fields: [física, química] }\n`);
const long = (t) => `${t}. ${'Texto largo y curioso del artículo. '.repeat(30)}`;

/** Fake Wikipedia API + LLM. `members` per request of categorymembers, `random` titles, `extracts` by title. */
function fakeWorld({ members = [['Pulpo', 'Imperio inca', 'Ya contado']], randomTitles = [], extracts = {}, meta = {}, llm }) {
  const calls = { wiki: [], llm: [] };
  let memberCall = 0;
  const impl = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname.endsWith('wikipedia.org')) {
      calls.wiki.push(u);
      const p = u.searchParams;
      if (p.get('list') === 'categorymembers') {
        const titles = members[Math.min(memberCall++, members.length - 1)];
        return Response.json({ query: { categorymembers: titles.map((title) => ({ ns: 0, title })) } });
      }
      if (p.get('list') === 'random') return Response.json({ query: { random: randomTitles.map((title) => ({ ns: 0, title })) } });
      const pages = p.get('titles').split('|').map((title) => (title in extracts || !Object.keys(extracts).length
        ? { title, extract: extracts[title] ?? long(title), fullurl: `https://es.wikipedia.org/wiki/${encodeURIComponent(title)}`, ...meta[title] }
        : { title, missing: true }));
      return Response.json({ query: { pages } });
    }
    const body = JSON.parse(init.body);
    calls.llm.push(body);
    const reply = llm(body, calls.llm.length);
    if (reply instanceof Response) return reply;
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
  };
  return { impl, calls };
}

const goodReply = () => ({ id: 0, headline: 'El animal con tres corazones', text: 'El pulpo tiene tres corazones y sangre azul. '.repeat(3), category: 'Naturaleza' });

test('off unless the profile has a learn block', async () => {
  const { impl, calls } = fakeWorld({ llm: goodReply });
  const result = await dailyFact({ profile: parseProfile(base), ctx: { env, fetchImpl: impl } });
  assert.equal(result.fact, null);
  assert.equal(calls.wiki.length + calls.llm.length, 0);
});

test('picks Wikipedia candidates not told before and lets the model explain one', async () => {
  const { impl, calls } = fakeWorld({ llm: goodReply });
  const history = [{ title: 'Ya contado', category: 'historia', at: NOW.toISOString() }];
  const { fact, model, errors } = await dailyFact({ profile, history, preferences: ['Le gusta el espacio'], ctx: { env, fetchImpl: impl, random: () => 0 } });

  assert.deepEqual(errors, []);
  assert.equal(model, 'primary');
  assert.equal(fact.headline, 'El animal con tres corazones');
  assert.equal(fact.category, 'naturaleza');
  assert.match(fact.url, /^https:\/\/es\.wikipedia\.org\/wiki\//);
  const asked = calls.wiki[1].searchParams.get('titles').split('|');
  assert.ok(!asked.includes('Ya contado'));
  assert.equal(calls.wiki[0].searchParams.get('cmtitle'), 'Category:Wikipedia:Artículos destacados');
  const [system, user] = calls.llm[0].messages;
  assert.match(system.content, /ya salieron temas de historia/);
  assert.match(system.content, /Nunca temas de: política/);
  assert.match(system.content, /Le gusta el espacio/);
  assert.match(system.content, /Estudia programación/);
  assert.match(user.content, /"titulo":"(Pulpo|Imperio inca)"/);
});

test('an empty spot in the category falls back to its start, then to long random articles', async () => {
  const short = { Aldea: 'Una aldea.', Teorema: long('Teorema') };
  const { impl, calls } = fakeWorld({ members: [[], []], randomTitles: ['Aldea', 'Teorema'], extracts: short, llm: goodReply });
  const { fact } = await dailyFact({ profile, ctx: { env, fetchImpl: impl, random: () => 0.99 } });
  assert.equal(calls.wiki.filter((u) => u.searchParams.get('list') === 'categorymembers').length, 2);
  assert.equal(fact.article, 'Teorema'); // the stub was left out
});

test('a failing model goes to the next one; total failure leaves no fact and never throws', async () => {
  const flaky = fakeWorld({ llm: (_, n) => (n === 1 ? new Response('{}', { status: 400 }) : goodReply()) });
  const ok = await dailyFact({ profile, ctx: { env, fetchImpl: flaky.impl } });
  assert.equal(ok.model, 'primary'); // backup chose, primary wrote
  assert.equal(ok.errors.length, 1);

  const writerDown = fakeWorld({ llm: (body) => (body.messages[0].content.includes('Elige UNO') ? { id: 0 } : new Response('{}', { status: 400 })) });
  const unwritten = await dailyFact({ profile, ctx: { env, fetchImpl: writerDown.impl } });
  assert.equal(unwritten.fact, null);
  assert.match(unwritten.errors[0], /^redacción primary/);

  const broken = fakeWorld({ llm: () => ({ nothing: true }) });
  const bad = await dailyFact({ profile, ctx: { env, fetchImpl: broken.impl } });
  assert.equal(bad.fact, null);
  assert.equal(bad.errors.length, 2);

  const down = await dailyFact({ profile, ctx: { env, fetchImpl: async () => new Response('no', { status: 500 }) } });
  assert.equal(down.fact, null);
  assert.match(down.errors[0], /^Wikipedia: HTTP 500/);
});

test('the writing prompt asks for a hook, the why with an example, and no overpromising headline', () => {
  const prompt = learnWritePrompt(profile, profile.learn);
  assert.match(prompt, /unas 90 palabras/);
  assert.match(prompt, /PROHIBIDO empezar definiendo/);
  assert.match(prompt, /toda cifra, fecha, nombre o hecho concreto tiene que estar en el artículo/);
  assert.match(prompt, /NO exagere/);
  assert.doesNotMatch(learnSystemPrompt(profile, profile.learn, { recent: [], preferences: [] }), /headline/);
  assert.equal(sample([1, 2, 3, 4, 5, 6, 7, 8], CANDIDATES, Math.random).length, CANDIDATES);
});

test('the piece goes at the end of the briefing, escaped, and a reply to it knows the story', () => {
  const fact = { article: 'Pulpo', headline: 'Tres <corazones>', text: 'Sangre azul & más.', category: 'naturaleza', url: 'https://es.wikipedia.org/wiki/Pulpo' };
  const [message] = composeBriefing([], { now: NOW, timeZone: 'Europe/Madrid', fact, failedSources: ['x'] });
  assert.match(message, /🧠 <b>Aprende algo hoy<\/b> · <i>naturaleza<\/i>\n<b>Tres &lt;corazones&gt;<\/b>\nSangre azul &amp; más\./);
  assert.ok(message.indexOf('Aprende algo hoy') < message.indexOf('Fuentes con problemas'));

  const state = rememberMessages(emptyState(), [{ id: 7, text: message }], [{ title: fact.headline, topic: 'aprende', url: fact.url, summaryEs: fact.text }], 'briefing', NOW);
  assert.equal(state.messages['7'].items[0].topic, 'aprende');
});

test('subjects told are remembered for two years', () => {
  const fact = { article: 'Pulpo', headline: 'h', text: 't', category: 'naturaleza', url: 'u' };
  const state = recordLearned(emptyState(), fact, new Date('2024-01-01T00:00:00Z'));
  assert.deepEqual(state.learned, [{ title: 'Pulpo', category: 'naturaleza', at: '2024-01-01T00:00:00.000Z' }]);
  assert.equal(prune(state, new Date('2025-06-01T00:00:00Z')).learned.length, 1);
  assert.equal(prune(state, new Date('2026-06-01T00:00:00Z')).learned.length, 0);
  assert.equal(recordLearned(state, null, NOW), state);
});

test('biographies and history are left out before the model sees them', async () => {
  const meta = {
    Vitelio: { categories: [{ title: 'Categoría:Nacidos en el siglo I' }], description: 'emperador romano' },
    'Batalla de Lepanto': { categories: [{ title: 'Categoría:Batallas de España' }] },
    Fotosíntesis: { categories: [{ title: 'Categoría:Fisiología vegetal' }] },
  };
  const { impl, calls } = fakeWorld({ members: [Object.keys(meta)], meta, llm: (body) => ({ ...goodReply(), id: 0 }) });
  const { fact } = await dailyFact({ profile, ctx: { env, fetchImpl: impl } });
  assert.equal(fact.article, 'Fotosíntesis');
  assert.equal(calls.wiki[1].searchParams.get('prop'), 'extracts|info|description|categories');
  assert.match(calls.llm[0].messages[0].content, /Nada de historia/);
});

test('when nothing fits the model asks for others, with fresh candidates, a few times at most', async () => {
  const pages = [['Uno'], ['Dos'], ['Tres'], ['Cuatro']];
  let choices = 0;
  const world = fakeWorld({ members: pages, llm: (body) => (!body.messages[0].content.includes('Elige UNO') ? goodReply() : ++choices === 2 ? { id: 0 } : { id: -1 }) });
  const second = await dailyFact({ profile, ctx: { env, fetchImpl: world.impl } });
  assert.equal(second.fact.article, 'Dos');

  const never = fakeWorld({ members: pages, llm: () => ({ id: -1 }) });
  const none = await dailyFact({ profile, ctx: { env, fetchImpl: never.impl } });
  assert.equal(none.fact, null);
  assert.equal(never.calls.llm.length, ROUNDS);
  assert.match(none.errors.at(-1), /ningún candidato encajó/);
});

test('ideas: the model proposes titles in a field, Wikipedia checks them and gives the text', async () => {
  const extracts = { 'Cero absoluto': long('Cero absoluto'), 'Efecto Mpemba': long('Efecto Mpemba') }; // the third does not exist
  const { impl, calls } = fakeWorld({
    extracts,
    llm: (body) => (body.messages[0].role === 'user' ? { titles: ['Cero absoluto', 'Efecto Mpemba', 'Tema inventado'] } : { ...goodReply(), id: 1 }),
  });
  const history = [{ title: 'Pulpo', category: 'animales', field: 'física', at: NOW.toISOString() }];
  const { fact } = await dailyFact({ profile: ideasProfile, history, ctx: { env, fetchImpl: impl, random: () => 0 } });

  const ideas = calls.llm[0];
  assert.match(ideas.messages[0].content, /campo "química"/); // física was used last time
  assert.match(ideas.messages[0].content, /Ya salieron \(no los repitas\): Pulpo/);
  assert.match(ideas.messages[0].content, /cero absoluto/);
  assert.equal(ideas.temperature, 0.9);
  assert.equal(calls.llm[1].temperature, 0.2);
  assert.ok(!calls.wiki.some((u) => u.searchParams.get('list') === 'categorymembers')); // no categories needed
  assert.equal(fact.article, 'Efecto Mpemba');
  assert.equal(fact.field, 'química');
  assert.equal(recordLearned(emptyState(), fact, NOW).learned[0].field, 'química');
});

test('ideas: none exists in Wikipedia, so the categories are used', async () => {
  const { impl, calls } = fakeWorld({ extracts: { Pulpo: long('Pulpo') }, llm: (body) => (body.messages[0].role === 'user' ? { titles: ['No existe'] } : goodReply()) });
  const { fact } = await dailyFact({ profile: ideasProfile, ctx: { env, fetchImpl: impl } });
  assert.equal(fact.article, 'Pulpo');
  assert.ok(calls.wiki.some((u) => u.searchParams.get('list') === 'categorymembers'));
});

test('biography categories that come in a follow-up request still count', async () => {
  let n = 0;
  const impl = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname.endsWith('wikipedia.org')) {
      if (u.searchParams.get('list')) return Response.json({ query: { categorymembers: [{ title: 'Jinete' }, { title: 'Fotosíntesis' }] } });
      if (u.searchParams.get('clcontinue')) return Response.json({ query: { pages: [{ title: 'Jinete', categories: [{ title: 'Categoría:Nacidos en Angol' }] }] } });
      n++;
      return Response.json({ continue: { clcontinue: '1|x', continue: '||' }, query: { pages: ['Jinete', 'Fotosíntesis'].map((title) => ({ title, extract: long(title), fullurl: 'https://es.wikipedia.org/wiki/x' })) } });
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(goodReply()) } }] });
  };
  const { fact } = await dailyFact({ profile, ctx: { env, fetchImpl: impl } });
  assert.equal(n, 2); // the batch, then the whole chosen article
  assert.equal(fact.article, 'Fotosíntesis');
});

test('pickField skips the fields of the last pieces', () => {
  const cfg = { ...ideasProfile.learn, fields: ['a', 'b', 'c'] };
  const history = [{ field: 'a' }, { field: 'c' }].map((h) => ({ title: 't', category: 'x', at: '', ...h }));
  assert.equal(pickField(cfg, history, () => 0.99), 'b');
  assert.equal(pickField(cfg, [...history, { title: 't', category: 'x', at: '', field: 'b' }], () => 0), 'a'); // all used: any
});

test('the chosen article is written from its whole text, not only the intro', async () => {
  const full = `${long('Efecto Mpemba')} Sección entera con el porqué y los experimentos.`;
  const impl = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname.endsWith('wikipedia.org')) {
      if (u.searchParams.get('list')) return Response.json({ query: { categorymembers: [{ title: 'Efecto Mpemba' }] } });
      const intro = u.searchParams.get('exintro') === '1';
      return Response.json({ query: { pages: [{ title: 'Efecto Mpemba', extract: intro ? long('Efecto Mpemba') : full, fullurl: 'https://es.wikipedia.org/wiki/Efecto_Mpemba' }] } });
    }
    const body = JSON.parse(init.body);
    if (body.messages[0].content.includes('Elige UNO')) return Response.json({ choices: [{ message: { content: '{"id":0}' } }] });
    assert.match(body.messages[1].content, /el porqué y los experimentos/);
    return Response.json({ choices: [{ message: { content: JSON.stringify(goodReply()) } }] });
  };
  const { fact } = await dailyFact({ profile, ctx: { env, fetchImpl: impl } });
  assert.equal(fact.article, 'Efecto Mpemba');
});
