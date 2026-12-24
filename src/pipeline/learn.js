// @ts-check
// "Aprende algo hoy": a short daily piece about a random subject, at the end of the briefing.
// The subject comes from a real Wikipedia article (featured or good articles by default), not
// from the model's memory: left alone, a model repeats the same trivia and sometimes makes
// it up. The model only picks one of a few candidates, varying the subject, and explains it.
import { z } from 'zod';
import { chatJson } from '../llm/client.js';
import { errorMessage } from '../collect.js';
import { fetchText } from '../http.js';

/** @typedef {import('../config.js').Profile} Profile */
/** @typedef {import('../config.js').LearnConfig} LearnConfig */
/** @typedef {import('../llm/client.js').LlmContext} LlmContext */

/** Subjects the model sorts each piece into, so it can vary them day to day. */
export const CATEGORIES = [
  'ciencia',
  'tecnología',
  'espacio',
  'naturaleza',
  'animales',
  'cuerpo humano',
  'mente',
  'matemáticas',
  'ingeniería',
  'materiales',
  'comida',
  'economía',
  'lenguaje',
  'arte y cultura',
  'geografía',
  'otros',
];

/** Candidates the model chooses from. */
export const CANDIDATES = 8;
/** Articles looked at per round, before the skip filter (the API gives at most 20 intros at once). */
export const SAMPLE = 20;
/** A model that finds nothing that fits gets fresh candidates, this many times in all. */
export const ROUNDS = 3;
/** Intro text sent per candidate: enough to explain it, cheap in tokens. */
export const TEXT_PER_CANDIDATE = 1500;
/** Intros shorter than this are stubs: not enough to learn anything. */
const MIN_TEXT = 400;
/** Categories of the last days, shown to the model so it picks something else. */
const RECENT_CATEGORIES = 7;

/**
 * @typedef {object} Article
 * @property {string} title
 * @property {string} url
 * @property {string} text Plain intro.
 * @property {string} [description]
 */

/**
 * @typedef {object} Learned One piece already sent.
 * @property {string} title Wikipedia article title.
 * @property {string} category
 * @property {string} [field] Field the ideas were asked for.
 * @property {string} at ISO time
 */

/**
 * @typedef {object} Fact
 * @property {string} article Wikipedia article title (to avoid repeating it).
 * @property {string} headline Short, catchy title written by the model.
 * @property {string} text
 * @property {string} category
 * @property {string} url
 * @property {string} [field]
 */

/** @param {string} lang */
const apiUrl = (lang) => `https://${lang}.wikipedia.org/w/api.php`;

/**
 * @param {string} lang
 * @param {Record<string, string>} params
 * @param {typeof fetch} [fetchImpl]
 */
async function api(lang, params, fetchImpl) {
  const query = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params });
  const text = await fetchText(`${apiUrl(lang)}?${query}`, { fetchImpl, headers: { Accept: 'application/json' } });
  return /** @type {any} */ (JSON.parse(text));
}

/** @param {() => number} random @param {number} n */
const randomIndex = (random, n) => Math.min(n - 1, Math.floor(random() * n));

/**
 * Up to `count` items of the list, at random.
 * @template T
 * @param {T[]} list
 * @param {number} count
 * @param {() => number} random
 */
export function sample(list, count, random) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomIndex(random, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

/**
 * Titles from one of the configured categories, starting at a random letter. A category
 * has thousands of articles: one page of 100 from a random spot is enough and costs one
 * request. If that spot is empty (end of the alphabet), the start of the category is used.
 * @param {LearnConfig} config
 * @param {{ fetchImpl?: typeof fetch, random: () => number }} ctx
 * @returns {Promise<string[]>}
 */
async function categoryTitles(config, { fetchImpl, random }) {
  if (config.categories.length === 0) return [];
  const category = config.categories[randomIndex(random, config.categories.length)];
  const letter = 'ABCDEFGHIJKLMNOPRSTUV'[randomIndex(random, 21)];
  const params = {
    list: 'categorymembers',
    cmtitle: /^(category|categor[ií]a):/i.test(category) ? category : `Category:${category}`,
    cmnamespace: '0',
    cmtype: 'page',
    cmlimit: '100',
  };
  /** @type {Array<Record<string, string>>} */
  const tries = [{ cmsort: 'sortkey', cmstartsortkeyprefix: letter }, {}];
  for (const extra of tries) {
    const data = await api(config.lang, { ...params, ...extra }, fetchImpl);
    const titles = (data?.query?.categorymembers ?? []).map((/** @type {any} */ m) => String(m.title));
    if (titles.length > 0) return titles;
  }
  return [];
}

/**
 * For the source check: how many articles each category gives at its start, and how many
 * of a sample have enough text. Counts only.
 * @param {LearnConfig} config
 * @param {{ fetchImpl?: typeof fetch }} [ctx]
 * @returns {Promise<Array<{ category: string, members: number, usable: number }>>}
 */
export async function checkLearnSources(config, ctx = {}) {
  const out = [];
  for (const category of config.categories) {
    const titles = await categoryTitles({ ...config, categories: [category] }, { ...ctx, random: () => 0 });
    const usable = await intros(titles.slice(0, SAMPLE), config, ctx);
    out.push({ category, members: titles.length, usable: usable.length });
  }
  return out;
}

/**
 * Random articles, for when the categories give nothing (renamed, wrong name).
 * @param {LearnConfig} config
 * @param {{ fetchImpl?: typeof fetch }} ctx
 * @returns {Promise<string[]>}
 */
async function randomTitles(config, { fetchImpl }) {
  const data = await api(config.lang, { list: 'random', rnnamespace: '0', rnlimit: '20' }, fetchImpl);
  return (data?.query?.random ?? []).map((/** @type {any} */ r) => String(r.title));
}

/**
 * Plain intros of the given articles, in one request. Stubs are left out, and so is any article
 * whose title, categories or short description match `skip` (biographies have "Nacidos en 1820").
 * @param {string[]} titles
 * @param {LearnConfig} config
 * @param {{ fetchImpl?: typeof fetch }} ctx
 * @returns {Promise<Article[]>}
 */
async function intros(titles, config, { fetchImpl }) {
  if (titles.length === 0) return [];
  const params = {
    prop: 'extracts|info|description|categories',
    cllimit: 'max',
    clshow: '!hidden',
    exintro: '1',
    explaintext: '1',
    exlimit: String(titles.length),
    inprop: 'url',
    redirects: '1',
    titles: titles.join('|'),
  };
  const data = await api(config.lang, params, fetchImpl);
  // The categories of all the pages share one limit: the rest come in follow-up requests. Without
  // them a biography can lose its "Nacidos en" category and pass the filter (it happened).
  /** @type {Map<string, any>} */
  const byTitle = new Map((data?.query?.pages ?? []).map((/** @type {any} */ p) => [String(p.title), p]));
  let next = data?.continue;
  for (let i = 0; next?.clcontinue && i < 5; i++) {
    const more = await api(config.lang, { ...params, prop: 'categories', ...next }, fetchImpl);
    for (const page of more?.query?.pages ?? []) {
      const known = byTitle.get(String(page.title));
      if (known && page.categories) known.categories = [...(known.categories ?? []), ...page.categories];
    }
    next = more?.continue;
  }
  const skip = config.skip.map(fold);
  /** @param {any} p */
  const skipped = (p) => {
    const labels = [String(p.title), ...(p.categories ?? []).map((/** @type {any} */ c) => String(c.title)), String(p.description ?? '')].map(fold);
    return labels.some((label) => skip.some((word) => label.includes(word)));
  };
  return [...byTitle.values()]
    .filter((/** @type {any} */ p) => !p.missing && typeof p.extract === 'string' && !skipped(p))
    .map((/** @type {any} */ p) => ({
      title: String(p.title),
      url: String(p.fullurl || `https://${config.lang}.wikipedia.org/wiki/${encodeURIComponent(String(p.title).replace(/ /g, '_'))}`),
      text: p.extract.replace(/\n{2,}/g, '\n').trim().slice(0, TEXT_PER_CANDIDATE),
      ...(p.description ? { description: String(p.description) } : {}),
    }))
    .filter((/** @type {Article} */ a) => a.text.length >= MIN_TEXT);
}

/** Fields recently asked for ideas are not asked again for this many pieces. */
const RECENT_FIELDS = 6;
/** Titles already told, shown to the idea prompt so it does not propose them again. */
const TOLD_IN_PROMPT = 80;

/**
 * A field for today's ideas, at random among those not used lately.
 * @param {LearnConfig} config
 * @param {Learned[]} history
 * @param {() => number} random
 */
export function pickField(config, history, random) {
  const recent = new Set(history.slice(-RECENT_FIELDS).map((h) => h.field));
  const open = config.fields.filter((f) => !recent.has(f));
  const from = open.length > 0 ? open : config.fields;
  return from[randomIndex(random, from.length)];
}

/**
 * @param {Profile} profile
 * @param {LearnConfig} config
 * @param {string} field
 * @param {string[]} told
 */
export function ideasPrompt(profile, config, field, told) {
  const who = profile.name || 'el usuario';
  return `Cada día ${who} aprende algo nuevo con un tema corto. Lo que busca: ${config.focus.trim()}

Propón 10 temas concretos del campo "${field}" que encajen con eso: ideas, fenómenos o hechos que sorprenden a quien no los conoce y que se pueden contar en un minuto. Variados entre sí y no los típicos de siempre.
Cada tema tiene que ser el TÍTULO EXACTO de un artículo que exista en la Wikipedia en ${config.lang === 'es' ? 'español' : `el idioma "${config.lang}"`} (por ejemplo "Cero absoluto", "Efecto Mpemba", "Paradoja de Fermi").
${config.avoid.length > 0 ? `Nunca temas de: ${config.avoid.join(', ')}.\n` : ''}${told.length > 0 ? `Ya salieron (no los repitas): ${told.join('; ')}\n` : ''}
Responde SOLO con JSON con esta forma exacta:
{"titles":["...","..."]}`;
}

const Ideas = z.object({ titles: z.array(z.string().trim().min(1).max(120)).min(1).max(20) });

/**
 * Article titles the model proposes for a field. Wikipedia then checks that each exists and
 * gives its text: the piece is written from that text, not from the model's memory.
 * @param {Profile} profile
 * @param {LearnConfig} config
 * @param {string} field
 * @param {Learned[]} history
 * @param {string[]} chain
 * @param {LlmContext} ctx
 * @param {string[]} errors
 * @returns {Promise<string[]>}
 */
async function proposeTitles(profile, config, field, history, chain, ctx, errors) {
  const told = history.slice(-TOLD_IN_PROMPT).map((h) => h.title);
  const messages = /** @type {import('../llm/client.js').ChatMessage[]} */ ([{ role: 'user', content: ideasPrompt(profile, config, field, told) }]);
  for (const name of chain) {
    const provider = profile.llm.providers[name];
    try {
      const { data } = await chatJson({ ...provider, temperature: 0.9 }, messages, ctx);
      return Ideas.parse(data).titles;
    } catch (error) {
      errors.push(`ideas ${name} (${provider.model}): ${errorMessage(error)}`);
    }
  }
  return [];
}

/** Lowercase without accents, for matching. @param {string} text */
const fold = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * A few articles not told before, to choose from.
 * @param {LearnConfig} config
 * @param {Set<string>} told Article titles already sent.
 * @param {{ fetchImpl?: typeof fetch, random: () => number }} ctx
 * @returns {Promise<Article[]>}
 */
export async function findCandidates(config, told, ctx) {
  const fresh = (/** @type {string[]} */ titles) => titles.filter((t) => !told.has(t));
  let titles = fresh(await categoryTitles(config, ctx));
  let articles = (await intros(sample(titles, SAMPLE, ctx.random), config, ctx)).slice(0, CANDIDATES);
  if (articles.length === 0) {
    // Random articles are mostly stubs (villages, species): ask for more, keep the long ones.
    titles = fresh(await randomTitles(config, ctx));
    articles = await intros(titles, config, ctx);
    articles = articles.sort((a, b) => b.text.length - a.text.length).slice(0, CANDIDATES);
  }
  return articles;
}

/**
 * @param {Profile} profile
 * @param {LearnConfig} config
 * @param {{ recent: string[], preferences: string[] }} context
 */
export function learnSystemPrompt(profile, config, { recent, preferences }) {
  const who = profile.name || 'el usuario';
  return `Eres Alfred, el mayordomo que cada día le escribe a ${who} su noticiero. Al final añades "Aprende algo hoy": un par de minutos para descubrir un tema nuevo, contado por encima, que le pueda despertar la curiosidad. Si le interesa, ya te preguntará más.
${profile.about ? `\nSobre ${who}: ${profile.about.trim()}\n` : ''}
Lo que busca ${who}: ${config.focus.trim()}

Recibes unos artículos de Wikipedia. Primero elige UNO:
- Que encaje con lo que busca. Si ninguno encaja, no fuerces: responde solo {"id":-1} y te mando otros.
- De los que encajan, el que tenga algo más sorprendente o curioso que contar a alguien que no sabe nada del tema.
- Varía: en los últimos días ya salieron temas de ${recent.length > 0 ? recent.join(', ') : '(nada aún)'}. Prefiere una categoría distinta si hay alguna buena.
${config.avoid.length > 0 ? `- Nunca temas de: ${config.avoid.join(', ')}.\n` : ''}${preferences.length > 0 ? `- Lo que ${who} ha dicho de sus gustos (úsalo solo si viene al caso): ${preferences.join(' / ')}\n` : ''}
Después escribe, en español de España:
- headline: un titular corto y con gancho (máximo 10 palabras), que no sea solo el nombre del artículo.
- text: unas ${config.words} palabras. Empieza por lo más llamativo y explica lo justo para entenderlo: qué es, por qué es curioso o importante, y algún dato concreto. Tono cercano y claro, como se lo contarías a un amigo; explica cualquier término técnico. Usa SOLO la información del artículo: no inventes nada ni lo completes con lo que sepas tú. Texto plano, sin HTML ni Markdown.
- category: una de ${CATEGORIES.join(', ')}.

Responde SOLO con JSON con esta forma exacta:
{"id":0,"headline":"...","text":"...","category":"..."}`;
}

/** @param {Article[]} articles */
export function learnUserPrompt(articles) {
  return [
    'Artículos:',
    ...articles.map((a, id) => JSON.stringify({ id, titulo: a.title, descripcion: a.description, texto: a.text })),
  ].join('\n');
}

const Reply = z.union([
  z.object({ id: z.coerce.number().int().min(0), headline: z.string().trim().min(1).max(200), text: z.string().trim().min(40).max(1500), category: z.string().trim().max(40).default('otros') }),
  z.object({ id: z.literal(-1).or(z.literal('-1')) }), // none fits
]);

/**
 * @typedef {object} LearnResult
 * @property {Fact | null} fact
 * @property {string | null} model Provider that wrote it.
 * @property {string[]} errors
 */

/**
 * Finds today's subject and has a model explain it. Never throws: a failure only
 * leaves the section out of the briefing.
 *
 * @param {object} params
 * @param {Profile} params.profile
 * @param {Learned[]} [params.history] What was already sent.
 * @param {string[]} [params.preferences] Learned in the chat.
 * @param {LlmContext & { random?: () => number }} [params.ctx]
 * @returns {Promise<LearnResult>}
 */
export async function dailyFact({ profile, history = [], preferences = [], ctx = {} }) {
  const { random = Math.random, ...llmCtx } = ctx;
  /** @type {LearnResult} */
  const result = { fact: null, model: null, errors: [] };
  const config = profile.learn;
  if (!config?.enabled) return result;

  const told = new Set(history.map((h) => h.title));
  const recent = [...new Set(history.slice(-RECENT_CATEGORIES).map((h) => h.category))];
  const system = learnSystemPrompt(profile, config, { recent, preferences });
  const chain = profile.llm.chat ?? profile.llm.write ?? profile.llm.briefing;
  /** @type {string[]} Fields asked in this run, so a new round tries another. */
  const asked = [];

  for (let round = 0; round < ROUNDS; round++) {
    const field = config.source === 'ideas' ? pickField(config, [...history, ...asked.map((f) => ({ title: '', category: '', field: f, at: '' }))], random) : undefined;
    /** @type {Article[]} */
    let articles = [];
    try {
      if (field) {
        asked.push(field);
        const titles = (await proposeTitles(profile, config, field, history, chain, llmCtx, result.errors)).filter((t) => !told.has(t));
        articles = (await intros(titles.slice(0, SAMPLE), config, { fetchImpl: llmCtx.fetchImpl })).filter((a) => !told.has(a.title)).slice(0, CANDIDATES);
      }
      // Categories (and random articles) when there are no ideas or none exists in Wikipedia.
      if (articles.length === 0) articles = await findCandidates(config, told, { fetchImpl: llmCtx.fetchImpl, random });
    } catch (error) {
      result.errors.push(`Wikipedia: ${errorMessage(error)}`);
      return result;
    }
    if (articles.length === 0) {
      if (round === 0) result.errors.push('Wikipedia: ningún artículo nuevo con texto suficiente');
      return result;
    }
    for (const a of articles) told.add(a.title); // a next round gets others
    const messages = /** @type {import('../llm/client.js').ChatMessage[]} */ ([
      { role: 'system', content: system },
      { role: 'user', content: learnUserPrompt(articles) },
    ]);
    let answered = false;
    for (const name of chain) {
      const provider = profile.llm.providers[name];
      try {
        const { data } = await chatJson(provider, messages, llmCtx);
        const reply = Reply.parse(data);
        answered = true;
        if (!('headline' in reply)) break; // none fits: next round
        const article = articles[reply.id];
        if (!article) throw new Error(`id ${reply.id} fuera de la lista`);
        const category = CATEGORIES.includes(reply.category.toLowerCase()) ? reply.category.toLowerCase() : 'otros';
        result.fact = { article: article.title, headline: reply.headline, text: reply.text, category, url: article.url, ...(field ? { field } : {}) };
        result.model = name;
        return result;
      } catch (error) {
        result.errors.push(`${name} (${provider.model}): ${errorMessage(error)}`);
      }
    }
    if (!answered) return result; // every model failed: another round would too
  }
  result.errors.push(`ningún candidato encajó en ${ROUNDS} rondas`);
  return result;
}
