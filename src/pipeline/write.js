// @ts-check
import { z } from 'zod';
import { chatJson } from '../llm/client.js';
import { errorMessage } from '../collect.js';
import { pool } from '../lib/pool.js';
import { readArticle } from './article.js';
import { styleBlock } from './score.js';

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
  summary_es: z.string().trim().max(1200).default(''), // empty: the headline already says it all
  same_as: z.coerce.number().int().nullish(),
});

/** @typedef {{ summary: string, sameAs: number | null }} Written */

/**
 * @typedef {object} Piece One item to write about, with the text gathered for it.
 * @property {number} id
 * @property {Scored} item
 * @property {string} text
 */

/**
 * @param {Profile} profile
 * @param {Set<string>} topics Topics present in this batch.
 * @param {string[]} [style] How the user asked, in the chat, to have things written.
 */
export function writeSystemPrompt(profile, topics, style = []) {
  const who = profile.name || 'el usuario';
  const lines = Object.entries(profile.topics)
    .filter(([name]) => topics.has(name))
    .map(([name, t]) => `- ${name} (${t.label}), ${t.summary_words} palabras como mucho. Le interesa: ${t.interest.trim()}`)
    .join('\n');

  return `Eres el redactor del noticiero personal de ${who}. ${who} lee estos resúmenes en el móvil para saber de qué va cada noticia antes de decidir si la abre.

Temas, largo máximo del resumen y lo que le interesa a ${who} de cada uno:
${lines}

Primero, repetidas: si una noticia cuenta LA MISMA historia que otra de la lista (el mismo hecho, aunque cambien el medio, el idioma, el tema o el enfoque), quédate con la más completa y en las demás pon same_as con su id y summary_es vacío.

Después, para cada noticia que se queda, escribe summary_es en español de España. Se muestra justo debajo del titular, así que ${who} ya ha leído el titular cuando lo lee:
- Solo lo que el titular NO dice: los detalles concretos del texto (quién, cuánto, cuándo, cómo, por qué, qué viene después) y por qué importa o qué cambia para ${who}, según lo que le interesa.
- Prohibido repetir el titular con otras palabras, aunque sea en parte. No vuelvas a contar el hecho del titular: dalo por sabido y sigue desde ahí.
- Respeta el largo máximo de su tema.
- Usa SOLO la información del texto recibido. No inventes nada ni lo completes con lo que sepas tú.
- Si no hay texto, o el texto no aporta nada que no diga ya el titular, deja summary_es vacío (""). Vacío es mejor que repetir.
- No empieces con "Esta noticia", "El artículo" o parecido. Sin opiniones ni adornos. Texto plano, sin HTML.

${styleBlock(who, style)}Ejemplo (inventado). Titular: "La empresa Solaria Norte abrirá una fábrica de paneles en Jaén".
Mal (repite el titular): "Solaria Norte construirá en Jaén una planta para fabricar paneles solares."
Bien (aporta): "Invertirá 120 millones y creará 400 empleos; abrirá en 2028 y será la mayor de Andalucía, según la Junta."

Responde SOLO con JSON con esta forma exacta, con una entrada por cada noticia recibida:
{"items":[{"id":0,"summary_es":"..."},{"id":1,"summary_es":"","same_as":0},{"id":2,"summary_es":""}]}`;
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
 * @param {Map<number, Written>} written
 * @param {LlmContext} ctx
 * @param {string[]} [style] Writing adjustments asked in the chat.
 */
async function writeWith(provider, pieces, profile, written, ctx, style = []) {
  for (const [index, batch] of batchByChars(pieces, provider).entries()) {
    if (index > 0 && provider.gap_seconds > 0) await (ctx.sleepImpl ?? sleep)(provider.gap_seconds * 1000);
    const { data, finishReason } = await chatJson(
      provider,
      [
        { role: 'system', content: writeSystemPrompt(profile, new Set(batch.map((p) => p.item.topic)), style) },
        { role: 'user', content: writeUserPrompt(batch) },
      ],
      ctx,
    );
    const ids = new Set(batch.map((p) => p.id));
    let answered = 0;
    for (const raw of /** @type {any} */ (data)?.items ?? []) {
      const entry = Entry.safeParse(raw);
      if (entry.success && ids.has(entry.data.id) && !written.has(entry.data.id)) {
        const sameAs = entry.data.same_as;
        written.set(entry.data.id, {
          summary: entry.data.summary_es,
          sameAs: sameAs != null && ids.has(sameAs) && sameAs !== entry.data.id ? sameAs : null,
        });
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
 * @property {number} written Items the model answered (a summary, or none when the headline says it all).
 * @property {number} dropped Chosen items removed because they repeated another chosen story.
 * @property {number} pagesRead Article pages opened (robots.txt allowing).
 * @property {number} blocked Pages skipped because robots.txt disallows them.
 * @property {string[]} models Providers that wrote at least one summary.
 * @property {string[]} errors One line per provider failure.
 */

/**
 * Second AI pass, only over the chosen items of `detail: summary` topics: gathers the
 * fullest text available (feed content or the article page) and asks for a summary of
 * the topic's length. Seeing all the chosen items at once, the model also flags stories
 * told twice (the scoring pass may have split them across batches).
 *
 * Updates the sections in place: `summaryEs` of each answered item, and repeated items
 * leave their section, handing their outlets and keys to the one that stays. An item
 * the model does not answer keeps the short summary from the scoring pass.
 *
 * @param {Section[]} sections
 * @param {Profile} profile
 * @param {string[]} chain Provider names, in order.
 * @param {LlmContext & { readImpl?: (item: Scored, ctx: object) => Promise<ArticleText>, style?: string[] }} [ctx]
 * @returns {Promise<WriteResult>}
 */
export async function writeSummaries(sections, profile, chain, ctx = {}) {
  const { readImpl = readArticle, style = [], ...llmCtx } = ctx;
  const items = sections.flatMap((s) => (s.topic.detail === 'summary' ? s.items : []));
  /** @type {WriteResult} */
  const result = { items: items.length, written: 0, dropped: 0, pagesRead: 0, blocked: 0, models: [], errors: [] };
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
  /** @type {Map<number, Written>} */
  const written = new Map();

  for (const name of chain) {
    const pending = pieces.filter((p) => !written.has(p.id));
    if (pending.length === 0) break;
    const provider = profile.llm.providers[name];
    const before = written.size;
    try {
      await writeWith(provider, pending, profile, written, llmCtx, style);
    } catch (error) {
      result.errors.push(`${name} (${provider.model}): ${errorMessage(error)}`);
    }
    if (written.size > before) result.models.push(name);
  }

  // Repeated stories: follow same_as to the item that stays (a cycle keeps the item).
  /** @param {number} id */
  const keeperOf = (id) => {
    const seen = new Set([id]);
    let current = id;
    for (let next = written.get(current)?.sameAs; next != null; next = written.get(current)?.sameAs) {
      if (seen.has(next)) return id;
      seen.add(next);
      current = next;
    }
    return current;
  };
  const drop = new Set();
  for (const id of written.keys()) {
    const keeper = keeperOf(id);
    if (keeper === id) continue;
    drop.add(items[id]);
    const kept = items[keeper];
    kept.sources += items[id].sources;
    kept.memberKeys = [...new Set([...(kept.memberKeys ?? [kept.key]), ...(items[id].memberKeys ?? [items[id].key])])];
  }
  for (const [id, { summary }] of written) if (!drop.has(items[id])) items[id].summaryEs = summary;
  for (const section of sections) section.items = section.items.filter((i) => !drop.has(i));

  result.written = written.size;
  result.dropped = drop.size;
  return result;
}
