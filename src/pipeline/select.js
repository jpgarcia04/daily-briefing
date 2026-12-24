// @ts-check

import { isExcluded, topicExcluders } from './filter.js';

/** @typedef {import('./score.js').Scored} Scored */
/** @typedef {import('../sources/index.js').Item} Item */
/** @typedef {import('../config.js').Profile} Profile */
/** @typedef {import('../config.js').TopicConfig} TopicConfig */

/**
 * @typedef {object} Section
 * @property {string} name Topic key.
 * @property {TopicConfig} topic
 * @property {Item[]} matches Football fixtures/results (no AI involved).
 * @property {Scored[]} items
 */

const NO_AI_MAX_ITEMS = 2;
const NO_AI_SKIP_THRESHOLD = 9; // topics this strict (politics) stay silent without AI

/**
 * Picks what goes into the briefing, topic by topic, in profile order.
 *
 * With AI: items whose final score reaches the topic threshold, best first, up to
 * max_items; plus up to always_max items tagged with one of always_tags
 * (e.g. confirmed Barça signings or injuries) even below the threshold. With
 * max_per_source, no source takes more places than that in its section.
 * Without AI: the top items by objective signals, fewer of them.
 *
 * @param {Scored[]} scored
 * @param {Item[]} matches
 * @param {Profile} profile
 * @param {{ aiUsed: boolean }} options
 * @returns {Section[]}
 */
export function selectSections(scored, matches, profile, { aiUsed }) {
  /** @type {Section[]} */
  const sections = [];
  // Checked again here: pooled items may have been scored before the list changed,
  // and the AI's Spanish title often names the sport ("...del Barcelona de baloncesto").
  const excluders = topicExcluders(profile);

  for (const [name, topic] of Object.entries(profile.topics)) {
    const pool = scored.filter((s) => s.topic === name && !isExcluded(s, excluders));
    /** @type {Scored[]} */
    let items;
    const take = taker(topic.max_per_source);

    if (aiUsed) {
      const ranked = [...pool].sort((a, b) => b.score - a.score);
      const always = take(ranked.filter((s) => s.aiScore != null && s.tags.some((t) => topic.always_tags.includes(t))), topic.always_max);
      const regular = take(
        ranked.filter((s) => s.aiScore != null && s.score >= topic.threshold && !always.includes(s)),
        topic.max_items - always.length,
      );
      items = [...always, ...regular].sort((a, b) => b.score - a.score);
    } else if (topic.threshold >= NO_AI_SKIP_THRESHOLD) {
      items = [];
    } else {
      items = take([...pool].sort((a, b) => b.objective - a.objective), Math.min(topic.max_items, NO_AI_MAX_ITEMS));
    }

    const topicMatches = matches
      .filter((m) => m.topic === name)
      .sort((a, b) => kindOrder(a) - kindOrder(b) || (a.publishedAt?.getTime() ?? 0) - (b.publishedAt?.getTime() ?? 0));

    if (items.length > 0 || topicMatches.length > 0) {
      sections.push({ name, topic, matches: topicMatches, items });
    }
  }
  return sections;
}

/**
 * Takes the first items of a ranked list, with at most `perSource` of each source counting
 * all the lists it is given (a section fills from two).
 * @param {number} [perSource]
 */
function taker(perSource = Infinity) {
  /** @type {Map<string, number>} */
  const taken = new Map();
  /** @param {Scored[]} ranked @param {number} max */
  return (ranked, max) => {
    /** @type {Scored[]} */
    const out = [];
    for (const item of ranked) {
      if (out.length >= max) break;
      const n = taken.get(item.sourceId) ?? 0;
      if (n >= perSource) continue;
      taken.set(item.sourceId, n + 1);
      out.push(item);
    }
    return out;
  };
}

/** Results before upcoming matches. @param {Item} m */
const kindOrder = (m) => (m.extra?.kind === 'last' ? 0 : 1);
