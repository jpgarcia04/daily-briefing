// @ts-check
import { z } from 'zod';
import { chatJson } from '../llm/client.js';
import { errorMessage } from '../collect.js';
import { pool } from '../lib/pool.js';
import { readArticle } from './article.js';

/** @typedef {import('./score.js').Scored} Scored */
/** @typedef {import('./select.js').Section} Section */
/** @typedef {import('../config.js').Profile} Profile */
/** @typedef {import('../config.js').ProviderConfig} ProviderConfig */
/** @typedef {import('../llm/client.js').LlmContext} LlmContext */
/** @typedef {import('./article.js').ArticleText} ArticleText */

/** Article text sent per item. Enough for a 70-word summary, cheap in tokens. */
export const TEXT_PER_ITEM = 3000;
const READ_CONCURRENCY = 4;

const Entry = z.object({
  id: z.coerce.number().int(),
  summary_es: z.string().trim().min(1).max(1200),
});

/**
 * @typedef {object} Piece One item to write about, with the text gathered for it.
 * @property {number} id
 * @property {Scored} item
 * @property {string} text
 */

/**
 * @param {Profile} profile
 * @param {Set<string>} topics Topics present in this batch.
 */
export function writeSystemPrompt(profile, topics) {
  const who = profile.name || 'el usuario';
  const lines = Object.entries(profile.topics)
    .filter(([name]) => topics.has(name))
    .map(([name, t]) => `- ${name} (${t.label}), ${t.summary_words} palabras como mucho. Le interesa: ${t.interest.trim()}`)
    .join('\n');

  return `Eres el redactor del noticiero personal de ${who}. ${who} lee estos resúmenes en el móvil para saber de qué va cada noticia antes de decidir si la abre.

Temas, largo máximo del resumen y lo que le interesa a ${who} de cada uno:
${lines}

Para cada noticia escribe summary_es en español de España:
- Qué es o qué ha pasado, con los datos concretos que importan (nombres, versiones, cifras, fechas).
- Si el largo lo permite, qué cambia o para qué le sirve a ${who}, según lo que le interesa.
- Respeta el largo máximo de su tema. Con 25 palabras o menos, una sola frase.
- Usa SOLO la información del titular y del texto recibidos. No inventes nada. Si el texto no da para más, escribe menos.
- No repitas el titular tal cual ni empieces con "Esta noticia", "El artículo" o parecido. Sin opiniones ni adornos.

Responde SOLO con JSON con esta forma exacta, con una entrada por cada noticia recibida:
{"items":[{"id":0,"summary_es":"..."}]}`;
}

/** @param {Piece[]} batch */
export function writeUserPrompt(batch) {
  const lines = batch.map((p) =>
    JSON.stringify({
      id: p.id,
      tema: p.item.topic,
      titular: p.item.titleEs || p.item.title,
      medio: p.item.publisher || p.item.sourceId,
      texto: p.text || undefined,
    }),
  );
  return `Noticias (${batch.length}):\n${lines.join('\n')}`;
}

/**
 * Splits pieces so each call stays under the provider's text budget
 * (Groq's free tier only takes a few thousand tokens per minute).
 * @param {Piece[]} pieces
 * @param {ProviderConfig} provider
 */
export function batchByChars(pieces, provider) {
  /** @type {Piece[][]} */
  const batches = [];
  let current = /** @type {Piece[]} */ ([]);
  let size = 0;
  for (const piece of pieces) {
    const cost = piece.text.length + piece.item.title.length + 100;
    const full = current.length >= provider.max_items_per_call || (current.length > 0 && size + cost > provider.max_chars_per_call);
    if (full) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(piece);
    size += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Writes with one provider, batch by batch, adding answers to `written` as they come.
 * Throws on the first failing batch: the next provider picks up what is left.
 * @param {ProviderConfig} provider
 * @param {Piece[]} pieces
 * @param {Profile} profile
 * @param {Map<number, string>} written
 * @param {LlmContext} ctx
 */
async function writeWith(provider, pieces, profile, written, ctx) {
  for (const [index, batch] of batchByChars(pieces, provider).entries()) {
    if (index > 0 && provider.gap_seconds > 0) await (ctx.sleepImpl ?? sleep)(provider.gap_seconds * 1000);
    const { data, finishReason } = await chatJson(
      provider,
      [
        { role: 'system', content: writeSystemPrompt(profile, new Set(batch.map((p) => p.item.topic))) },
        { role: 'user', content: writeUserPrompt(batch) },
      ],
      ctx,
    );
    const ids = new Set(batch.map((p) => p.id));
    let answered = 0;
    for (const raw of /** @type {any} */ (data)?.items ?? []) {
      const entry = Entry.safeParse(raw);
      if (entry.success && ids.has(entry.data.id) && !written.has(entry.data.id)) {
        written.set(entry.data.id, entry.data.summary_es);
        answered++;
      }
    }
    if (answered === 0) {
      const why = finishReason && finishReason !== 'stop' ? ` (finish_reason: ${finishReason})` : '';
      throw new Error(`Model wrote none of ${batch.length} summaries${why}`);
    }
  }
}

/**
 * @typedef {object} WriteResult
 * @property {number} items Items that needed a summary.
 * @property {number} written Summaries rewritten from the fuller text.
 * @property {number} pagesRead Article pages opened (robots.txt allowing).
 * @property {number} blocked Pages skipped because robots.txt disallows them.
 * @property {string[]} models Providers that wrote at least one summary.
 * @property {string[]} errors One line per provider failure.
 */

/**
 * Second AI pass, only over the chosen items of `detail: summary` topics: gathers the
 * fullest text available (feed content or the article page) and asks for a summary of
 * the topic's length. Updates `summaryEs` in place; an item the model does not answer
 * keeps the short summary from the scoring pass.
 *
 * @param {Section[]} sections
 * @param {Profile} profile
 * @param {string[]} chain Provider names, in order.
 * @param {LlmContext & { readImpl?: (item: Scored, ctx: object) => Promise<ArticleText> }} [ctx]
 * @returns {Promise<WriteResult>}
 */
export async function writeSummaries(sections, profile, chain, ctx = {}) {
  const { readImpl = readArticle, ...llmCtx } = ctx;
  const items = sections.flatMap((s) => (s.topic.detail === 'summary' ? s.items : []));
  /** @type {WriteResult} */
  const result = { items: items.length, written: 0, pagesRead: 0, blocked: 0, models: [], errors: [] };
  if (items.length === 0) return result;

  const robots = new Map();
  const texts = await pool(items, READ_CONCURRENCY, async (item) =>
    profile.topics[item.topic]?.read_article
      ? readImpl(item, { fetchImpl: llmCtx.fetchImpl, robots })
      : { text: item.content || item.summary || '', from: /** @type {const} */ ('feed') },
  );
  result.pagesRead = texts.filter((t) => t.from === 'page').length;
  result.blocked = texts.filter((t) => t.from === 'blocked').length;

  /** @type {Piece[]} */
  const pieces = items.map((item, id) => ({ id, item, text: texts[id].text.slice(0, TEXT_PER_ITEM) }));
  /** @type {Map<number, string>} */
  const written = new Map();

  for (const name of chain) {
    const pending = pieces.filter((p) => !written.has(p.id));
    if (pending.length === 0) break;
    const provider = profile.llm.providers[name];
    const before = written.size;
    try {
      await writeWith(provider, pending, profile, written, llmCtx);
    } catch (error) {
      result.errors.push(`${name} (${provider.model}): ${errorMessage(error)}`);
    }
    if (written.size > before) result.models.push(name);
  }

  for (const [id, summary] of written) items[id].summaryEs = summary;
  result.written = written.size;
  return result;
}
