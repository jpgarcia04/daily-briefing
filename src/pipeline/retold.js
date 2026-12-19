// @ts-check
// The last check before anything is sent: is it a story Alfred already told? The word
// match in known.js only catches near-identical headlines, and the scoring prompt has the
// known stories buried among many rules, so a new angle on yesterday's news ("Anthropic
// unveils hundreds of potential biological AI discoveries" after "Anthropic launches Claude
// Conjectures with $100M in grants") went out three times. Here the model answers only that
// question, for the few items about to be sent, with their Spanish headline and summary.
import { z } from 'zod';
import { chatJson } from '../llm/client.js';
import { errorMessage } from '../collect.js';

/** @typedef {import('../config.js').Profile} Profile */
/** @typedef {import('../llm/client.js').LlmContext} LlmContext */
/** @typedef {import('./score.js').Scored} Scored */

/**
 * @typedef {object} ToldStory
 * @property {string} title Spanish headline as it was sent.
 * @property {string} [original] The outlet's headline.
 * @property {string} [topic]
 */

/** Text budget for the stories already told (newest first): a week of them fits easily. */
export const TOLD_CHARS = 8000;

const Reply = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      same_as: z.string().nullish(),
    }),
  ),
});

/**
 * @typedef {object} RetoldResult
 * @property {Scored[]} kept In the same order as received.
 * @property {Array<{ item: Scored, sameAs: string }>} retold Dropped, with the story they retell.
 * @property {string | null} model Who answered, or null when no call was needed or none answered.
 * @property {string[]} errors
 */

/**
 * Newest told stories of these topics that fit in `maxChars`, oldest first.
 * @param {ToldStory[]} told
 * @param {Set<string>} topics
 * @param {number} maxChars
 */
export function toldFor(told, topics, maxChars) {
  /** @type {ToldStory[]} */
  const out = [];
  let size = 0;
  for (let i = told.length - 1; i >= 0; i--) {
    const story = told[i];
    if (!story?.title || (story.topic && !topics.has(story.topic))) continue;
    size += story.title.length + (story.original?.length ?? 0) + 12;
    if (size > maxChars) break;
    out.push(story);
  }
  return out.reverse();
}

/** @param {string} who */
export const retoldPrompt = (who) => `Eres el verificador de repetidas del noticiero de ${who}. Recibes las historias que ya se le han contado (Y1, Y2...) y las noticias que se le van a enviar ahora (N1, N2...).

Para cada noticia N di si cuenta LA MISMA historia que una ya contada o que una N anterior de la lista: el mismo anuncio, lanzamiento, fichaje, partido o suceso, aunque el medio, el idioma, el enfoque o el titular sean otros, aunque el titular no nombre el producto o la persona, y aunque añada detalles menores (cifras, reacciones, opiniones, análisis).
NO es la misma si trae un hecho nuevo importante: el resultado de un partido del que solo se había contado la previa, un fichaje cerrado que antes era rumor, la salida de algo que antes solo se había anunciado, una lesión nueva...

Responde SOLO con JSON con esta forma exacta, una entrada por cada N:
{"items":[{"id":"N1","same_as":"Y3"},{"id":"N2","same_as":null},{"id":"N3","same_as":"N2"}]}`;

/**
 * @param {Scored[]} items
 * @param {ToldStory[]} told
 */
export function retoldUserPrompt(items, told) {
  const toldLines = told.map((s, i) => `Y${i + 1}: ${s.title}${s.original && s.original !== s.title ? ` | original: ${s.original}` : ''}`);
  const newLines = items.map((item, i) => {
    const parts = [`N${i + 1}: ${item.titleEs || item.title}`];
    if (item.titleEs && item.titleEs !== item.title) parts.push(`original: ${item.title}`);
    if (item.summaryEs) parts.push(`resumen: ${item.summaryEs}`);
    return parts.join(' | ');
  });
  return `Ya contadas:\n${toldLines.join('\n') || '(ninguna)'}\n\nPara enviar ahora:\n${newLines.join('\n')}`;
}

/**
 * Drops the items that retell a story already told, or one earlier in the same list. One
 * small call to the first provider of `chain` that answers. If none answers, everything is
 * kept: a repeat is better than losing an alert or the whole briefing.
 *
 * Nothing is asked when there is nothing to compare: no told story of these topics and a
 * single item.
 *
 * @param {Scored[]} items About to be sent.
 * @param {ToldStory[]} told Stories already told, oldest first.
 * @param {Profile} profile
 * @param {string[]} chain Provider names, in order.
 * @param {LlmContext} [ctx]
 * @returns {Promise<RetoldResult>}
 */
export async function dropRetold(items, told, profile, chain, ctx = {}) {
  /** @type {RetoldResult} */
  const result = { kept: items, retold: [], model: null, errors: [] };
  if (items.length === 0) return result;
  const topics = new Set(items.map((i) => i.topic));
  const known = toldFor(told, topics, TOLD_CHARS);
  if (known.length === 0 && items.length < 2) return result;

  const messages = [
    { role: /** @type {const} */ ('system'), content: retoldPrompt(profile.name || 'el usuario') },
    { role: /** @type {const} */ ('user'), content: retoldUserPrompt(items, known) },
  ];
  for (const name of chain) {
    const provider = profile.llm.providers[name];
    try {
      const { data } = await chatJson(provider, messages, ctx);
      const parsed = Reply.parse(data);
      const sameAs = new Map(parsed.items.map((e) => [e.id.trim().toUpperCase(), e.same_as?.trim().toUpperCase() || null]));
      /** @type {Scored[]} */
      const kept = [];
      items.forEach((item, i) => {
        const ref = sameAs.get(`N${i + 1}`);
        const told = ref?.match(/^Y(\d+)$/);
        const earlier = ref?.match(/^N(\d+)$/);
        if (told && Number(told[1]) >= 1 && Number(told[1]) <= known.length) {
          result.retold.push({ item, sameAs: known[Number(told[1]) - 1].title });
          return;
        }
        // Only an earlier item that stays: "N2 same as N3" or a chain to a dropped one keeps it.
        const target = earlier ? items[Number(earlier[1]) - 1] : undefined;
        if (target && Number(earlier?.[1]) - 1 < i && kept.includes(target)) {
          target.sources += item.sources;
          target.memberKeys = [...new Set([...(target.memberKeys ?? [target.key]), ...(item.memberKeys ?? [item.key])])];
          result.retold.push({ item, sameAs: target.titleEs || target.title });
          return;
        }
        kept.push(item);
      });
      return { ...result, kept, model: name };
    } catch (error) {
      result.errors.push(`${name} (${provider.model}): ${errorMessage(error)}`);
    }
  }
  return result;
}
