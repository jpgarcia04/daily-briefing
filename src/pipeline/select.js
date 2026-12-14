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
 * (e.g. confirmed Barça signings or injuries) even below the threshold.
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

    if (aiUsed) {
      const ranked = [...pool].sort((a, b) => b.score - a.score);
      const always = ranked
        .filter((s) => s.aiScore != null && s.tags.some((t) => topic.always_tags.includes(t)))
        .slice(0, topic.always_max);
      const regular = ranked
        .filter((s) => s.aiScore != null && s.score >= topic.threshold && !always.includes(s))
        .slice(0, Math.max(0, topic.max_items - always.length));
      items = [...always, ...regular].sort((a, b) => b.score - a.score);
    } else if (topic.threshold >= NO_AI_SKIP_THRESHOLD) {
      items = [];
    } else {
      items = [...pool]
        .sort((a, b) => b.objective - a.objective)
        .slice(0, Math.min(topic.max_items, NO_AI_MAX_ITEMS));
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

/** Results before upcoming matches. @param {Item} m */
const kindOrder = (m) => (m.extra?.kind === 'last' ? 0 : 1);
