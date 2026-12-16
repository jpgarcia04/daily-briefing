// @ts-check
import { titleTokens, jaccard } from './filter.js';

/** @typedef {import('./filter.js').Candidate} Candidate */

/**
 * A story Alfred already has: told (alert or briefing) or waiting in the pool.
 * @typedef {object} KnownRef
 * @property {string[]} titles Original headline and/or the Spanish one.
 * @property {string} [topic] Without a topic it matches any topic.
 * @property {string} [key] Pool key, when the story is waiting in the pool.
 */

/** Same rule as the grouping in prefilter: most words of the headline in common. */
export const KNOWN_SIMILARITY = 0.6;

/**
 * Splits candidates into new stories and repeats of known ones, before the AI: a repeat
 * costs no tokens. A repeat of a pooled story adds its outlet to that story; a repeat of
 * a story already told is only marked as read. Matching is by headline words (accents,
 * case and stopwords ignored), within the topic, and strict on purpose: when in doubt the
 * AI decides, with the known stories in its prompt.
 *
 * @param {Candidate[]} candidates
 * @param {KnownRef[]} known
 * @returns {{ fresh: Candidate[], repeats: Array<{ candidate: Candidate, known: KnownRef }> }}
 */
export function splitKnown(candidates, known) {
  const refs = known.map((k) => ({ ref: k, tokens: k.titles.filter(Boolean).map(titleTokens).filter((t) => t.size >= 3) }));
  /** @type {Candidate[]} */
  const fresh = [];
  /** @type {Array<{ candidate: Candidate, known: KnownRef }>} */
  const repeats = [];
  for (const candidate of candidates) {
    const tokens = titleTokens(candidate.title);
    const hit =
      tokens.size >= 3
        ? refs.find(({ ref, tokens: list }) => (!ref.topic || ref.topic === candidate.topic) && list.some((t) => jaccard(tokens, t) >= KNOWN_SIMILARITY))
        : undefined;
    if (hit) repeats.push({ candidate, known: hit.ref });
    else fresh.push(candidate);
  }
  return { fresh, repeats };
}

/** @param {Candidate} c */
export const keysOf = (c) => c.memberKeys ?? [c.key];
