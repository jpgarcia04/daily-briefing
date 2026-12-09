// @ts-check
import { z } from 'zod';
import { chatJson } from '../llm/client.js';
import { errorMessage } from '../collect.js';

/** @typedef {import('./filter.js').Candidate} Candidate */
/** @typedef {import('../config.js').Profile} Profile */
/** @typedef {import('../config.js').ProviderConfig} ProviderConfig */
/** @typedef {import('../llm/client.js').LlmContext} LlmContext */

/**
 * @typedef {Candidate & { aiScore: number | null, score: number, titleEs: string, reason: string, tags: string[] }} Scored
 */

export const TAGS = ['fichaje', 'rumor', 'lesion', 'lanzamiento', 'driver', 'bios', 'problema'];

const Entry = z.object({
  id: z.coerce.number().int(),
  score: z.coerce.number().min(1).max(10),
  title_es: z.string().max(200).optional(),
  reason: z.string().max(200).default(''),
  tags: z.array(z.string()).default([]),
});

/**
 * @param {Profile} profile
 * @param {Set<string>} topics Topics present in this batch.
 */
export function systemPrompt(profile, topics) {
  const who = profile.name || 'el usuario';
  const interests = Object.entries(profile.topics)
    .filter(([name]) => topics.has(name))
    .map(([name, t]) => `- ${name} (${t.label}): ${t.interest.trim()}`)
    .join('\n');

  return `Eres el editor del noticiero personal de ${who}. Valoras noticias según SUS intereses, no según su importancia general.

Intereses por tema:
${interests}

Para cada noticia devuelve:
- id y score: de 1 a 10, cuánto le interesa a ${who} según el interés de su tema. 10 = imprescindible hoy; 7 = merece estar en el noticiero; 4 o menos = no le interesa. Sé exigente: la mayoría deben puntuar bajo.
Si score es 5 o menos, devuelve SOLO id y score. Si es 6 o más, añade además:
- title_es: titular en español de España, de 90 caracteres como mucho, fiel al original y sin añadir datos que no estén en la noticia.
- reason: por qué le importa a ${who}, en 12 palabras como mucho.
- tags: solo de esta lista y solo si aplican: ${TAGS.join(', ')}. "fichaje" solo si el fichaje está cerrado u oficial; si no, "rumor". "lesion" solo para lesiones confirmadas.

Las señales (fuentes, oficial, puntos_hn) son orientativas: muchas fuentes suele significar que es relevante.
Responde SOLO con JSON con esta forma exacta, con una entrada por cada noticia recibida (no te saltes ninguna):
{"items":[{"id":0,"score":3},{"id":1,"score":8,"title_es":"...","reason":"...","tags":[]}]}`;
}

/** @param {Candidate[]} batch */
export function userPrompt(batch) {
  const lines = batch.map((c, id) =>
    JSON.stringify({
      id,
      tema: c.topic,
      titular: c.title,
      medio: c.publisher || c.sourceId,
      resumen: c.summary ? c.summary.slice(0, 200) : undefined,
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
      byId.set(parsed.data.id, {
        ...parsed.data,
        tags: parsed.data.tags.filter((t) => TAGS.includes(t)),
      });
    }
  }
  return byId;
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
 * @param {LlmContext & { sleepImpl?: (ms: number) => Promise<void> }} ctx
 */
async function scoreWith(provider, candidates, profile, ctx) {
  const batches = chunk(candidates, provider.max_items_per_call);
  /** @type {Scored[]} */
  const scored = [];
  for (const [index, batch] of batches.entries()) {
    if (index > 0 && provider.gap_seconds > 0) await (ctx.sleepImpl ?? sleep)(provider.gap_seconds * 1000);
    const { data: reply, finishReason } = await chatJson(
      provider,
      [
        { role: 'system', content: systemPrompt(profile, new Set(batch.map((c) => c.topic))) },
        { role: 'user', content: userPrompt(batch) },
      ],
      ctx,
    );
    const byId = parseReply(reply, batch.length);
    if (byId.size < batch.length / 2) {
      const why = finishReason && finishReason !== 'stop' ? ` (finish_reason: ${finishReason})` : '';
      throw new Error(`Model answered only ${byId.size} of ${batch.length} items${why}`);
    }
    batch.forEach((c, id) => {
      const entry = byId.get(id);
      // An item the model skipped is treated as uninteresting rather than guessed.
      const aiScore = entry ? entry.score : null;
      scored.push({
        ...c,
        aiScore,
        score: aiScore == null ? 0 : Math.min(10, aiScore + bonus(c)),
        titleEs: entry?.title_es || c.title,
        reason: entry?.reason ?? '',
        tags: entry?.tags ?? [],
      });
    });
  }
  return scored;
}

/**
 * @typedef {object} ScoreResult
 * @property {Scored[]} items
 * @property {string | null} model Provider name that worked, or null if none did.
 * @property {string[]} errors One line per provider that failed.
 */

/**
 * Tries each provider in order. If all fail, returns the candidates unscored
 * (aiScore null) so the briefing still goes out, ranked by objective signals.
 *
 * @param {Candidate[]} candidates
 * @param {Profile} profile
 * @param {string[]} chain Provider names, in order.
 * @param {LlmContext & { sleepImpl?: (ms: number) => Promise<void> }} [ctx]
 * @returns {Promise<ScoreResult>}
 */
export async function scoreCandidates(candidates, profile, chain, ctx = {}) {
  if (candidates.length === 0) return { items: [], model: null, errors: [] };
  const errors = [];
  for (const name of chain) {
    const provider = profile.llm.providers[name];
    try {
      const items = await scoreWith(provider, candidates, profile, ctx);
      return { items, model: name, errors };
    } catch (error) {
      errors.push(`${name} (${provider.model}): ${errorMessage(error)}`);
    }
  }
  return {
    items: candidates.map((c) => ({ ...c, aiScore: null, score: 0, titleEs: c.title, reason: '', tags: [] })),
    model: null,
    errors,
  };
}
