// @ts-check
// Talking to Alfred: the hourly check reads what the user wrote in Telegram (getUpdates),
// understands it with the AI and answers. "Explain it" and questions are researched: a
// Google News search, a few articles read, and an answer written only from them, with links.
import { z } from 'zod';
import { chatJson } from './llm/client.js';
import { errorMessage } from './collect.js';
import { fetchGoogleNews } from './sources/google-news.js';
import { readArticle } from './pipeline/article.js';
import { escapeHtml } from './pipeline/compose.js';
import { pool as runPool } from './lib/pool.js';
import { isQuiet, localParts } from './schedule.js';

/** @typedef {import('./config.js').Profile} Profile */
/** @typedef {import('./state.js').State} State */
/** @typedef {import('./state.js').SentMessage} SentMessage */
/** @typedef {import('./telegram.js').IncomingMessage} IncomingMessage */
/** @typedef {import('./llm/client.js').LlmContext} LlmContext */
/** @typedef {SentMessage['items'][number]} Story */

/** @typedef {{ at: string, text: string, topic?: string }} Preference */

export const MAX_PREFERENCES = 30;
const MAX_CONTEXT_STORIES = 25;
const MAX_MUTE_HOURS = 72;
const ARTICLES_TO_READ = 5;
const TEXT_PER_ARTICLE = 2500;
const MIN_ARTICLE_TEXT = 400;

export const INTENTS = /** @type {const} */ (['explicar', 'pregunta', 'mas', 'menos', 'silencio', 'reanudar', 'estado', 'preferencias', 'olvidar', 'charla']);

const Understood = z.object({
  id: z.coerce.number().int(),
  intent: z.enum(INTENTS).catch('charla'),
  item: z.coerce.number().int().nullish(),
  query: z.string().max(200).nullish(),
  query_en: z.string().max(200).nullish(),
  hours: z.coerce.number().positive().nullish(),
  preference: z.string().max(300).nullish(),
  topic: z.string().max(40).nullish(),
  forget: z.coerce.number().int().nullish(),
  reply: z.string().max(1000).nullish(),
});
/** @typedef {z.infer<typeof Understood>} UnderstoodMessage */

/**
 * Records which stories each sent message carried (by their link in the text), so a
 * reply to it can be about one of them.
 * @param {State} state
 * @param {Array<{ id: number, text: string }>} sent
 * @param {Array<{ title?: string, titleEs?: string, topic: string, url: string, summaryEs?: string, summary?: string, publisher?: string }>} items
 * @param {SentMessage['kind']} kind
 * @param {Date} now
 * @returns {State}
 */
export function rememberMessages(state, sent, items, kind, now) {
  const messages = { ...state.messages };
  for (const { id, text } of sent) {
    if (!id) continue;
    const told = items
      .filter((i) => i.url && text.includes(escapeHtml(i.url).replace(/"/g, '&quot;')))
      .map((i) => ({
        title: i.titleEs || i.title || '',
        topic: i.topic,
        url: i.url,
        ...(i.summaryEs ? { summary: i.summaryEs } : {}),
        ...(i.publisher ? { publisher: i.publisher } : {}),
      }));
    messages[String(id)] = { at: now.toISOString(), kind, items: told };
  }
  return { ...state, messages };
}

/**
 * The stories a message can be about: those of the message it replies to, or else
 * those of the last day's messages, newest first.
 * @param {IncomingMessage} message
 * @param {State} state
 * @param {Date} now
 * @returns {Story[]}
 */
export function storiesFor(message, state, now) {
  if (message.replyTo != null && state.messages[String(message.replyTo)]) {
    return state.messages[String(message.replyTo)].items;
  }
  const dayAgo = now.getTime() - 86_400_000;
  return Object.values(state.messages)
    .filter((m) => new Date(m.at).getTime() >= dayAgo)
    .sort((a, b) => b.at.localeCompare(a.at))
    .flatMap((m) => m.items)
    .slice(0, MAX_CONTEXT_STORIES);
}

/**
 * @param {Profile} profile
 * @param {Preference[]} preferences
 * @param {Date} now
 */
export function understandPrompt(profile, preferences, now) {
  const who = profile.name || 'el usuario';
  const { date, time } = localParts(now, profile.timezone);
  const topics = Object.entries(profile.topics).map(([name, t]) => `${name} (${t.label})`).join(', ');
  const prefs = preferences.length ? preferences.map((p, i) => `${i}: ${p.text}`).join('\n') : '(ninguna)';
  return `Eres Alfred, el mayordomo de noticias de ${who} en Telegram. Te llegan sus mensajes. Ahora son las ${time} del ${date} (hora local).
Temas del noticiero: ${topics}.
Preferencias que ya te ha pedido (índice: texto):
${prefs}

Cada mensaje trae "noticias": las de el mensaje al que responde o, si no responde a ninguno, las de tus últimos mensajes. "cita" es la parte que citó, si citó algo.
Para cada mensaje devuelve:
- id
- intent, una de:
  explicar: quiere saber más de una noticia ("explícamelo", "cuéntame más", "¿y esto?").
  pregunta: pregunta por algo de actualidad que no es una de esas noticias, o pide buscar algo.
  mas / menos: quiere más o menos noticias de algo ("me encanta", "esto no me interesa", "menos política").
  silencio: que no le avises durante un tiempo. reanudar: que vuelvas a avisar.
  estado: cómo estás funcionando. preferencias: qué has aprendido de él. olvidar: que borres una preferencia.
  charla: cualquier otra cosa (saludo, gracias, algo que no entiendes).
- item: índice de la noticia de la que habla, si es una de "noticias" (usa la cita o lo que diga); si no está claro, null.
- query (explicar y pregunta): búsqueda para Google Noticias, de 3 a 8 palabras clave, en español; query_en: la misma en inglés si el tema se cubre mejor en inglés (tecnología, IA, internacional), si no null.
- hours (silencio): horas de pausa, contando desde ahora (por ejemplo "hasta mañana" = hasta las 9:00 de mañana).
- preference (mas y menos): la preferencia en una frase corta y concreta, en tercera persona ("Quiere más noticias de fichajes del Barça", "No le interesan las rondas de financiación de IA"). topic: el tema, si encaja en uno.
- forget (olvidar): índice de la preferencia a borrar.
- reply (solo charla, o explicar sin noticia clara): respuesta corta y amable en español, como mayordomo. Si es explicar y no sabes de qué noticia habla, pregúntaselo.
Responde SOLO con JSON: {"items":[{"id":0,"intent":"explicar","item":2,"query":"...","query_en":null}]}`;
}

/**
 * @param {Array<{ message: IncomingMessage, stories: Story[] }>} batch
 */
export function understandInput(batch) {
  return batch
    .map(({ message, stories }, id) =>
      JSON.stringify({
        id,
        texto: message.text,
        cita: message.quote || undefined,
        noticias: stories.map((s, i) => ({ i, titular: s.title, tema: s.topic })),
      }),
    )
    .join('\n');
}

/**
 * Tries each provider of the chain in order.
 * @param {Profile} profile
 * @param {string[]} chain
 * @param {import('./llm/client.js').ChatMessage[]} messages
 * @param {LlmContext} ctx
 */
async function askChain(profile, chain, messages, ctx) {
  const errors = [];
  for (const name of chain) {
    const provider = profile.llm.providers[name];
    try {
      const { data } = await chatJson(provider, messages, ctx);
      return { data, model: name, errors };
    } catch (error) {
      errors.push(`${name}: ${errorMessage(error)}`);
    }
  }
  return { data: null, model: null, errors };
}

/**
 * Articles about a story or a question: the story itself first (when there is one), then
 * Google News results in Spanish and, if given, in English. Only pages that robots.txt
 * allows and that give real text are kept.
 *
 * @param {{ story?: Story, query: string, queryEn?: string | null }} params
 * @param {{ fetchImpl?: typeof fetch, gapMs?: number, readImpl?: typeof readArticle }} [ctx]
 * @returns {Promise<Array<{ title: string, publisher: string, url: string, text: string }>>}
 */
export async function gatherArticles({ story, query, queryEn }, ctx = {}) {
  /** @type {import('./sources/index.js').Item[]} */
  const found = [];
  const search = async (/** @type {string} */ q, /** @type {string} */ lang, /** @type {string} */ country) => {
    try {
      const source = /** @type {any} */ ({ id: 'chat', type: 'google_news', topic: story?.topic ?? 'chat', official: false, enabled: true, query: q, lang, country, when: '7d' });
      found.push(...(await fetchGoogleNews(source, { fetchImpl: ctx.fetchImpl, gapMs: ctx.gapMs, retryDelayMs: 3_000 })).slice(0, 6));
    } catch {
      // one search failing leaves the other
    }
  };
  if (query) await search(query, 'es', 'ES');
  if (queryEn) await search(queryEn, 'en', 'US');

  const seen = new Set();
  const list = [
    ...(story ? [{ sourceId: 'chat', topic: story.topic, official: false, title: story.title, url: story.url, publishedAt: null, summary: story.summary ?? '', publisher: story.publisher }] : []),
    ...found,
  ].filter((i) => {
    const id = `${i.publisher ?? ''}|${i.url}`;
    if (seen.has(id) || seen.has(i.url)) return false;
    seen.add(id);
    seen.add(i.url);
    return true;
  });

  const read = ctx.readImpl ?? readArticle;
  const robots = new Map();
  const texts = await runPool(list.slice(0, ARTICLES_TO_READ + 3), 3, async (item) => ({ item, ...(await read(item, { fetchImpl: ctx.fetchImpl, robots })) }));
  return texts
    .filter((t) => t.text.length >= MIN_ARTICLE_TEXT)
    .slice(0, ARTICLES_TO_READ)
    .map((t) => ({ title: t.item.title, publisher: t.item.publisher ?? '', url: t.item.url, text: t.text.slice(0, TEXT_PER_ARTICLE) }));
}

/**
 * @param {Profile} profile
 * @param {{ story?: Story, request: string }} params
 */
export function researchPrompt(profile, { story, request }) {
  const who = profile.name || 'el usuario';
  const told = story
    ? `Ya le contaste esta noticia: "${story.title}"${story.summary ? `, con este resumen: "${story.summary}"` : ''}. No se lo repitas: cuéntale lo que NO le dijiste.`
    : '';
  return `Eres Alfred, el mayordomo de noticias de ${who}. Te ha escrito: "${request}". ${told}
Te paso artículos que acabas de leer (de varios medios). Escribe la respuesta en español:
- Solo con información de esos textos. No completes con lo que sepas tú ni inventes cifras, nombres o fechas.
- Lo que aporta de verdad: contexto, detalles concretos (quién, cuánto, cuándo, cómo), qué opinan las partes, qué viene después y por qué le importa a ${who}.
- Si los medios no coinciden en algo, dilo.
- Entre 120 y 220 palabras, en párrafos cortos, texto plano sin HTML ni markdown.
- Si los textos no responden a lo que pide, dilo con franqueza en una frase.
Responde SOLO con JSON: {"answer":"...","used":[0,2]} (used: ids de los artículos que usaste).`;
}

/**
 * Researches and writes the answer message (Telegram HTML), or null if nothing was found.
 * @param {object} params
 * @param {Profile} params.profile
 * @param {string[]} params.chain
 * @param {Story} [params.story]
 * @param {string} params.request What the user wrote.
 * @param {string} params.query
 * @param {string | null} [params.queryEn]
 * @param {LlmContext & { gapMs?: number, readImpl?: typeof readArticle }} params.ctx
 * @returns {Promise<{ text: string, sources: Story[] } | null>}
 */
export async function research({ profile, chain, story, request, query, queryEn, ctx }) {
  const articles = await gatherArticles({ story, query, queryEn }, ctx);
  if (articles.length === 0) return null;
  const input = articles.map((a, id) => JSON.stringify({ id, medio: a.publisher, titular: a.title, texto: a.text })).join('\n');
  const { data } = await askChain(profile, chain, [
    { role: 'system', content: researchPrompt(profile, { story, request }) },
    { role: 'user', content: `Artículos (${articles.length}):\n${input}` },
  ], ctx);
  const reply = /** @type {{ answer?: unknown, used?: unknown }} */ (data ?? {});
  const answer = typeof reply.answer === 'string' ? reply.answer.trim() : '';
  if (!answer) throw new Error('the AI wrote no answer');
  /** @type {number[]} */
  const used = Array.isArray(reply.used) ? reply.used.map(Number).filter((n) => articles[n]) : [];
  const cited = (used.length > 0 ? used.map((n) => articles[n]) : articles).slice(0, ARTICLES_TO_READ);
  const heading = story ? story.title : query;
  const links = cited.map((a) => `<a href="${escapeHtml(a.url).replace(/"/g, '&quot;')}">${escapeHtml(a.publisher || new URL(a.url).hostname)}</a>`).join(' · ');
  return {
    text: `💬 <b>${escapeHtml(heading)}</b>\n\n${escapeHtml(answer)}\n\n<i>Fuentes:</i> ${links}`,
    sources: cited.map((a) => ({ title: a.title, topic: story?.topic ?? 'chat', url: a.url, publisher: a.publisher })),
  };
}

/**
 * @param {State} state
 * @param {Preference[]} preferences
 * @param {Profile} profile
 */
export function statusText(state, preferences, profile) {
  const failing = Object.entries(state.failures);
  const lines = [
    '🎩 <b>Estado de Alfred</b>',
    `• Último noticiero: ${escapeHtml(state.lastBriefing ?? 'ninguno todavía')}`,
    `• Avisos hoy: ${state.alerts.count}${state.muteUntil ? ` · en pausa hasta ${escapeHtml(localTime(state.muteUntil, profile.timezone))}` : ''}`,
    `• Guardadas para el próximo noticiero: ${Object.keys(state.pool).length}`,
    `• Preferencias aprendidas: ${preferences.length}`,
    failing.length
      ? `• Fuentes con fallos: ${failing.map(([id, since]) => `${escapeHtml(id)} (desde ${escapeHtml(localTime(since, profile.timezone))})`).join(', ')}`
      : '• Todas las fuentes funcionan.',
  ];
  return lines.join('\n');
}

/** @param {string} iso @param {string} timeZone */
const localTime = (iso, timeZone) => {
  const { date, time } = localParts(new Date(iso), timeZone);
  return `${date} ${time}`;
};

/**
 * @typedef {object} ConverseResult
 * @property {State} state
 * @property {Preference[]} preferences
 * @property {number} read Messages from the user read.
 * @property {number} answered Replies sent.
 * @property {string[]} errors
 * @property {object[]} log Private log lines (what was asked and understood).
 */

/**
 * Reads and answers the user's messages. Never throws: a failure is reported and the
 * messages not handled stay in Telegram for the next run.
 *
 * @param {object} params
 * @param {Profile} params.profile
 * @param {State} params.state
 * @param {Preference[]} params.preferences
 * @param {Date} params.now
 * @param {(offset: number | null) => Promise<{ messages: IncomingMessage[], nextOffset: number | undefined }>} params.readUpdates
 * @param {(text: string, options: { silent: boolean, replyTo: number }) => Promise<{ messageId: number } | unknown>} params.reply
 * @param {LlmContext & { gapMs?: number, readImpl?: typeof readArticle }} [params.ctx]
 * @returns {Promise<ConverseResult>}
 */
export async function converse({ profile, state, preferences, now, readUpdates, reply, ctx = {} }) {
  /** @type {ConverseResult} */
  const result = { state, preferences, read: 0, answered: 0, errors: [], log: [] };
  let updates;
  try {
    updates = await readUpdates(state.telegram.offset);
  } catch (error) {
    result.errors.push(errorMessage(error));
    return result;
  }
  const setOffset = (/** @type {number | undefined} */ offset) => {
    if (offset != null) result.state = { ...result.state, telegram: { offset } };
  };
  result.read = updates.messages.length;
  if (updates.messages.length === 0) {
    setOffset(updates.nextOffset);
    return result;
  }

  const chain = profile.llm.write ?? profile.llm.briefing;
  const batch = updates.messages.map((message) => ({ message, stories: storiesFor(message, state, now) }));
  const understood = await askChain(profile, chain, [
    { role: 'system', content: understandPrompt(profile, preferences, now) },
    { role: 'user', content: `Mensajes (${batch.length}):\n${understandInput(batch)}` },
  ], ctx);
  if (!understood.data) {
    // No model: leave the messages in Telegram, the next run tries again.
    result.errors.push(...understood.errors.map((e) => `entender: ${e}`));
    return result;
  }
  /** @type {Map<number, UnderstoodMessage>} */
  const byId = new Map();
  for (const raw of /** @type {any} */ (understood.data)?.items ?? []) {
    const parsed = Understood.safeParse(raw);
    if (parsed.success) byId.set(parsed.data.id, parsed.data);
  }

  const silent = isQuiet(now, profile.timezone, /** @type {[string, string]} */ (profile.alerts.quiet_hours));
  for (const [id, { message, stories }] of batch.entries()) {
    const u = byId.get(id) ?? { id, intent: /** @type {const} */ ('charla'), reply: null };
    const story = u.item != null ? stories[u.item] : undefined;
    result.log.push({ at: now.toISOString(), type: 'chat', text: message.text, intent: u.intent, story: story?.title });
    try {
      const answer = await handle(u, { message, story, profile, chain, now, ctx, result });
      const sent = /** @type {any} */ (await reply(answer.text, { silent, replyTo: message.id }));
      result.answered++;
      if (sent?.messageId) {
        result.state = {
          ...result.state,
          messages: { ...result.state.messages, [String(sent.messageId)]: { at: now.toISOString(), kind: 'reply', items: answer.sources ?? [] } },
        };
      }
    } catch (error) {
      result.errors.push(`mensaje: ${errorMessage(error)}`);
      try {
        await reply('Perdona, no he podido con esto ahora mismo. Inténtalo otra vez en un rato.', { silent, replyTo: message.id });
      } catch {
        // Telegram is down too: the error is already reported
      }
    }
    setOffset(message.updateId + 1); // handled (or apologised for): never answered twice
  }
  setOffset(updates.nextOffset);
  return result;
}

/**
 * @param {UnderstoodMessage} u
 * @param {{ message: IncomingMessage, story?: Story, profile: Profile, chain: string[], now: Date, ctx: object, result: ConverseResult }} env
 * @returns {Promise<{ text: string, sources?: Story[] }>}
 */
async function handle(u, { message, story, profile, chain, now, ctx, result }) {
  switch (u.intent) {
    case 'explicar':
    case 'pregunta': {
      if (u.intent === 'explicar' && !story && !u.query) {
        return { text: escapeHtml(u.reply || '¿De qué noticia me hablas? Respóndeme sobre ella o cítala y te lo cuento.') };
      }
      const query = u.query || story?.title || message.text;
      const found = await research({ profile, chain, story, request: message.text, query, queryEn: u.query_en, ctx });
      return found ?? { text: `No he encontrado nada más sobre «${escapeHtml(query)}» en Google Noticias de esta semana.` };
    }
    case 'mas':
    case 'menos': {
      const text = (u.preference || message.text).trim();
      const entry = { at: now.toISOString(), text, ...(u.topic && profile.topics[u.topic] ? { topic: u.topic } : {}) };
      result.preferences = [...result.preferences, entry].slice(-MAX_PREFERENCES);
      return { text: `Apuntado: ${escapeHtml(text)}. Lo tendré en cuenta desde la próxima revisión.` };
    }
    case 'silencio': {
      const hours = Math.min(u.hours ?? 2, MAX_MUTE_HOURS);
      const until = new Date(now.getTime() + hours * 3_600_000);
      result.state = { ...result.state, muteUntil: until.toISOString() };
      return { text: `De acuerdo: sin avisos hasta el ${escapeHtml(localTime(until.toISOString(), profile.timezone))}. El noticiero de las ${escapeHtml(profile.briefing_time)} sale igual.` };
    }
    case 'reanudar':
      result.state = { ...result.state, muteUntil: null };
      return { text: 'Vuelvo a avisarte de lo importante.' };
    case 'estado':
      return { text: statusText(result.state, result.preferences, profile) };
    case 'preferencias':
      return {
        text: result.preferences.length
          ? `Lo que he aprendido de ti:\n${result.preferences.map((p, i) => `${i + 1}. ${escapeHtml(p.text)}`).join('\n')}\n\nPara borrar una, dime "olvida la 2" (o la que sea).`
          : 'Aún no me has pedido nada. Responde a una noticia con "más de esto" o "menos de esto".',
      };
    case 'olvidar': {
      const index = u.forget;
      const gone = index != null ? result.preferences[index] : undefined;
      if (!gone) return { text: 'No sé cuál quieres que olvide. Escríbeme "preferencias" y dime el número.' };
      result.preferences = result.preferences.filter((_, i) => i !== index);
      return { text: `Olvidado: ${escapeHtml(gone.text)}.` };
    }
    default:
      return { text: escapeHtml(u.reply || 'A su servicio. Puedes responderme a una noticia con "explícamelo", "más de esto" o "menos de esto", o pedirme "silencio 2 h".') };
  }
}

/**
 * Preferences file in the data repo: { version: 1, items: [...] }. Missing means none.
 * @param {string} text
 * @returns {Preference[]}
 */
export function parsePreferences(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.items)) throw new Error('Unrecognised preferences file');
  return data.items.filter((/** @type {any} */ p) => typeof p?.text === 'string' && p.text.trim());
}

/** @param {Preference[]} preferences */
export const serializePreferences = (preferences) => `${JSON.stringify({ version: 1, items: preferences }, null, 2)}\n`;
