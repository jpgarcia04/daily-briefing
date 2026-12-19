import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProfile } from '../src/config.js';
import { dailyFact, learnSystemPrompt, sample, CANDIDATES, ROUNDS } from '../src/pipeline/learn.js';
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
const profile = parseProfile(`${base}learn: { avoid: [política] }\n`);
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
  assert.equal(ok.model, 'backup');
  assert.equal(ok.errors.length, 1);

  const broken = fakeWorld({ llm: () => ({ nothing: true }) });
  const bad = await dailyFact({ profile, ctx: { env, fetchImpl: broken.impl } });
  assert.equal(bad.fact, null);
  assert.equal(bad.errors.length, 2);

  const down = await dailyFact({ profile, ctx: { env, fetchImpl: async () => new Response('no', { status: 500 }) } });
  assert.equal(down.fact, null);
  assert.match(down.errors[0], /^Wikipedia: HTTP 500/);
});

test('unknown categories become "otros"; prompt shows the configured length', () => {
  assert.match(learnSystemPrompt(profile, profile.learn, { recent: [], preferences: [] }), /unas 90 palabras/);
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
  const world = fakeWorld({ members: pages, llm: (_, n) => (n === 2 ? goodReply() : { id: -1 }) });
  const second = await dailyFact({ profile, ctx: { env, fetchImpl: world.impl } });
  assert.equal(second.fact.article, 'Dos');

  const never = fakeWorld({ members: pages, llm: () => ({ id: -1 }) });
  const none = await dailyFact({ profile, ctx: { env, fetchImpl: never.impl } });
  assert.equal(none.fact, null);
  assert.equal(never.calls.llm.length, ROUNDS);
  assert.match(none.errors.at(-1), /ningún candidato encajó/);
});
