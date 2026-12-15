// @ts-check
import { z } from 'zod';
import { chatJson } from '../llm/client.js';
import { errorMessage } from '../collect.js';
import { isGoogleNews, representativeScore } from './filter.js';

/** @typedef {import('./filter.js').Candidate} Candidate */
/** @typedef {import('../config.js').Profile} Profile */
/** @typedef {import('../config.js').ProviderConfig} ProviderConfig */
/** @typedef {import('../llm/client.js').LlmContext} LlmContext */

/**
 * @typedef {Candidate & {
 *   aiScore: number | null,
 *   score: number,
 *   titleEs: string,
 *   reason: string,
 *   summaryEs: string,
 *   tags: string[],
 * }} Scored
 */

/**
 * @typedef {object} ScoreContext Extra facts the model should know about.
 * @property {string[]} [matches] Match lines already in the briefing (results, fixtures).
 * @property {string[]} [known] Stories already told or already waiting for the briefing.
 */

export const TAGS = ['fichaje', 'rumor', 'lesion', 'lanzamiento', 'driver', 'bios', 'problema'];

const Entry = z.object({
  id: z.coerce.number().int(),
  score: z.coerce.number().min(1).max(10),
  title_es: z.string().max(200).optional(),
  reason: z.string().max(200).default(''),
  summary_es: z.string().max(500).default(''),
  tags: z.array(z.string()).default([]),
  same_as: z.coerce.number().int().nullish(),
});

/** @param {Profile} profile @param {string} topic */
const detailOf = (profile, topic) => profile.topics[topic]?.detail ?? 'reason';

/**
 * @param {Profile} profile
 * @param {Set<string>} topics Topics present in this batch.
 * @param {ScoreContext} [context]
 */
export function systemPrompt(profile, topics, context = {}) {
  const who = profile.name || 'el usuario';
  const present = Object.entries(profile.topics).filter(([name]) => topics.has(name));
  const interests = present.map(([name, t]) => `- ${name} (${t.label}): ${t.interest.trim()}`).join('\n');
  const summaryTopics = present.filter(([, t]) => t.detail === 'summary').map(([name]) => name);
  const reasonTopics = present.filter(([, t]) => t.detail === 'reason').map(([name]) => name);

  const extras = [];
  if (reasonTopics.length > 0) {
    extras.push(`- reason (solo temas ${reasonTopics.join(', ')}): por qué le importa a ${who}, en 12 palabras como mucho, concreto (nada de "noticia relevante").`);
  }
  if (summaryTopics.length > 0) {
    extras.push(`- summary_es (solo temas ${summaryTopics.join(', ')}): 1 frase, 25 palabras como mucho, con los detalles del resumen recibido que el titular NO dice (quién, cuánto, cuándo, por qué). Va debajo del titular: nunca lo repitas con otras palabras. Si no hay resumen o no añade nada al titular, "". Usa SOLO la información recibida; no inventes cifras, nombres ni detalles.`);
  }

  const matches = context.matches?.length
    ? `\nEstos partidos ya salen en el noticiero con su resultado o su fecha:\n${context.matches.map((m) => `- ${m}`).join('\n')}\nDe las crónicas y previas de cada uno de esos partidos quédate como mucho con UNA: la que más aporte (datos y estadísticas, declaraciones, análisis, lesiones, polémica) y no se limite a repetir el marcador o la fecha. Las demás de ese partido, same_as hacia ella.\n`
    : '';

  const known = context.known?.length
    ? `\nEstas historias ya se le han contado a ${who} o ya están guardadas para su noticiero:\n${context.known.map((k) => `- ${k}`).join('\n')}\nSi una noticia cuenta una de ellas sin un hecho nuevo importante, score 1 aunque el medio o el titular sean otros.\n`
    : '';

  return `Eres el editor del noticiero personal de ${who}. Valoras noticias según SUS intereses, no según su importancia general.

Intereses por tema:
${interests}
${matches}${known}
Para cada noticia devuelve:
- id y score: de 1 a 10, cuánto le interesa a ${who} según el interés de su tema. 10 = imprescindible hoy; 7 = merece estar en el noticiero; 4 o menos = no le interesa. Sé exigente: la mayoría deben puntuar bajo.
  Si la noticia no trata del asunto de su tema (por ejemplo, otro deporte en un tema de fútbol, aunque sea del mismo club), score 1.
  Si solo es el trámite de algo que ya se sabía (la gala o la entrega de un premio ya anunciado, la presentación de un fichaje ya cerrado, otra crónica de un partido ya contado), score 4 o menos salvo que traiga un hecho nuevo importante.
- same_as: si cuenta LA MISMA historia que otra noticia de la lista (el mismo hecho, aunque el titular, el medio o el tema sean distintos), elige la más completa y concreta del grupo y en todas las demás pon same_as con el id de esa. La elegida no lleva same_as.

Si score es 5 o menos, o la noticia lleva same_as, devuelve SOLO id, score y same_as (si aplica). Si es 6 o más, añade además:
- title_es: titular en español de España, de 90 caracteres como mucho, fiel al original y sin añadir datos que no estén en la noticia.
${extras.join('\n')}
- tags: solo de esta lista y solo si aplican: ${TAGS.join(', ')}. "fichaje" solo si el fichaje está cerrado u oficial; si no, "rumor". "lesion" solo para lesiones confirmadas.

Las señales (fuentes, oficial, puntos_hn) son orientativas: muchas fuentes suele significar que es relevante.
Responde SOLO con JSON con esta forma exacta, con una entrada por cada noticia recibida (no te saltes ninguna):
{"items":[{"id":0,"score":3},{"id":1,"score":8,"title_es":"...","tags":[]},{"id":2,"score":7,"same_as":1}]}`;
}

/**
 * @param {Candidate[]} batch
 * @param {Profile} profile
 */
export function userPrompt(batch, profile) {
  const lines = batch.map((c, id) =>
    JSON.stringify({
      id,
      tema: c.topic,
      titular: c.title,
      medio: c.publisher || c.sourceId,
      // Summary topics get more context so the model has something to summarise.
      resumen: c.summary ? c.summary.slice(0, detailOf(profile, c.topic) === 'summary' ? 450 : 200) : undefined,
      fuentes: c.sources > 1 ? c.sources : undefined,
      oficial: c.official || undefined,
      puntos_hn: c.extra?.points ?? undefined,
    }),
  );
  return `Noticias (${batch.length}):\n${lines.join('\n')}`;
}

/**
 * Objective bonus added to the AI score.
 * @param {Candidate} c
 */
export function bonus(c) {
  const points = Number(c.extra?.points ?? 0);
  return (c.sources >= 3 ? 1 : 0) + (c.official ? 0.5 : 0) + (points >= 500 ? 1 : points >= 300 ? 0.5 : 0);
}

/**
 * Validates the model reply entry by entry: one broken entry never discards the rest.
 * @param {unknown} reply
 * @param {number} size
 * @returns {Map<number, z.infer<typeof Entry>>}
 */
export function parseReply(reply, size) {
  /** @type {Map<number, z.infer<typeof Entry>>} */
  const byId = new Map();
  const list = /** @type {any} */ (reply)?.items;
  if (!Array.isArray(list)) return byId;
  for (const raw of list) {
    const parsed = Entry.safeParse(raw);
    if (parsed.success && parsed.data.id >= 0 && parsed.data.id < size && !byId.has(parsed.data.id)) {
      const sameAs = parsed.data.same_as;
      byId.set(parsed.data.id, {
        ...parsed.data,
        same_as: sameAs != null && sameAs >= 0 && sameAs < size && sameAs !== parsed.data.id ? sameAs : null,
        tags: parsed.data.tags.filter((t) => TAGS.includes(t)),
      });
    }
  }
  return byId;
}

/**
 * Follows same_as links to the story's representative. Broken links and cycles
 * resolve to the item itself, so nothing is lost by a model mistake.
 * @param {number} id
 * @param {Map<number, z.infer<typeof Entry>>} byId
 */
export function representativeOf(id, byId) {
  const seen = new Set([id]);
  let current = id;
  for (;;) {
    const next = byId.get(current)?.same_as;
    if (next == null || !byId.has(next)) return current;
    if (seen.has(next)) return id; // cycle
    seen.add(next);
    current = next;
  }
}

/**
 * Applies one batch reply: duplicates fold into their representative, which
 * inherits their outlets and official flag before the bonus is computed.
 *
 * @param {Candidate[]} batch
 * @param {Map<number, z.infer<typeof Entry>>} byId
 * @returns {Scored[]}
 */
export function applyReply(batch, byId) {
  /** @type {Map<number, { outlets: Set<string>, official: boolean, merged: number, members: Candidate[] }>} */
  const groups = new Map();
  batch.forEach((c, id) => {
    const rep = representativeOf(id, byId);
    const group = groups.get(rep) ?? { outlets: new Set(), official: false, merged: 0, members: [] };
    // Each candidate already stands for `sources` outlets; keep them distinct by id.
    for (let i = 0; i < c.sources; i++) group.outlets.add(`${id}:${i}`);
    group.official ||= c.official;
    group.members.push(c);
    if (rep !== id) group.merged++;
    groups.set(rep, group);
  });

  /** @type {Scored[]} */
  const scored = [];
  for (const [rep, group] of groups) {
    const entry = byId.get(rep);
    // The model's pick tells the story; a direct link with text from the same group
    // is better to open and to summarise than a Google News redirect.
    const direct = isGoogleNews(batch[rep])
      ? group.members.filter((m) => !isGoogleNews(m)).sort((a, b) => representativeScore(b) - representativeScore(a))[0]
      : undefined;
    const c = direct ? { ...direct, topic: batch[rep].topic } : batch[rep];
    const memberKeys = [...new Set(group.members.flatMap((m) => m.memberKeys ?? [m.key]))];
    const merged = { ...c, key: batch[rep].key, memberKeys, sources: group.outlets.size, official: group.official };
    // An item the model skipped is treated as uninteresting rather than guessed.
    const aiScore = entry ? entry.score : null;
    scored.push({
      ...merged,
      aiScore,
      score: aiScore == null ? 0 : Math.min(10, aiScore + bonus(merged)),
      titleEs: entry?.title_es || c.title,
      reason: entry?.reason ?? '',
      summaryEs: entry?.summary_es ?? '',
      tags: entry?.tags ?? [],
    });
  }
  return scored;
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @template T
 * @param {T[]} list
 * @param {number} size
 */
function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Scores all candidates with one provider (in batches if the provider needs it).
 * Throws if any batch fails or if the model skipped most items.
 *
 * @param {ProviderConfig} provider
 * @param {Candidate[]} candidates
 * @param {Profile} profile
 * @param {ScoreContext} context
 * @param {LlmContext} ctx
 */
async function scoreWith(provider, candidates, profile, context, ctx) {
  const batches = chunk(candidates, provider.max_items_per_call);
  /** @type {Scored[]} */
  const scored = [];
  for (const [index, batch] of batches.entries()) {
    if (index > 0 && provider.gap_seconds > 0) await (ctx.sleepImpl ?? sleep)(provider.gap_seconds * 1000);
    const { data: reply, finishReason } = await chatJson(
      provider,
      [
        { role: 'system', content: systemPrompt(profile, new Set(batch.map((c) => c.topic)), context) },
        { role: 'user', content: userPrompt(batch, profile) },
      ],
      ctx,
    );
    const byId = parseReply(reply, batch.length);
    if (byId.size < batch.length / 2) {
      const why = finishReason && finishReason !== 'stop' ? ` (finish_reason: ${finishReason})` : '';
      throw new Error(`Model answered only ${byId.size} of ${batch.length} items${why}`);
    }
    scored.push(...applyReply(batch, byId));
  }
  return scored;
}

/**
 * @typedef {object} ScoreResult
 * @property {Scored[]} items
 * @property {string | null} model Provider name that worked, or null if none did.
 * @property {string[]} errors One line per provider that failed.
 * @property {number} merged How many candidates were folded into another story.
 */

/**
 * Tries each provider in order. If all fail, returns the candidates unscored
 * (aiScore null) so the briefing still goes out, ranked by objective signals.
 *
 * @param {Candidate[]} candidates
 * @param {Profile} profile
 * @param {string[]} chain Provider names, in order.
 * @param {LlmContext & { context?: ScoreContext }} [ctx]
 * @returns {Promise<ScoreResult>}
 */
export async function scoreCandidates(candidates, profile, chain, ctx = {}) {
  if (candidates.length === 0) return { items: [], model: null, errors: [], merged: 0 };
  const { context = {}, ...llmCtx } = ctx;
  const errors = [];
  for (const name of chain) {
    const provider = profile.llm.providers[name];
    try {
      const items = await scoreWith(provider, candidates, profile, context, llmCtx);
      return { items, model: name, errors, merged: candidates.length - items.length };
    } catch (error) {
      errors.push(`${name} (${provider.model}): ${errorMessage(error)}`);
    }
  }
  return {
    items: candidates.map((c) => ({ ...c, aiScore: null, score: 0, titleEs: c.title, reason: '', summaryEs: '', tags: [] })),
    model: null,
    errors,
    merged: 0,
  };
}
