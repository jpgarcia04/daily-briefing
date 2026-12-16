// @ts-check
// The private score log: one JSON line per item the AI scored 5 or more, plus a count of
// the rest, written to the data repo (never to the public logs). It is what thresholds
// and the AI's judgement can be tuned with later, by numbers instead of by eye.
import { hashKey } from './state.js';
import { bonus } from './pipeline/score.js';

/** @typedef {import('./pipeline/score.js').Scored} Scored */

/** Items below this get only a count: most news scores low and would bloat the log. */
export const LOG_MIN_AI_SCORE = 5;

/**
 * @param {object} params
 * @param {'hourly' | 'briefing'} params.run
 * @param {Date} params.now
 * @param {string | null} params.model
 * @param {Scored[]} params.items
 * @param {(item: Scored) => string} params.outcome aviso, pool, noticiero, excluida, descartada...
 * @returns {object[]}
 */
export function scoreLog({ run, now, model, items, outcome }) {
  const at = now.toISOString();
  /** @type {Record<string, Record<string, number>>} topic -> AI score -> how many */
  const low = {};
  const lines = [];
  for (const item of items) {
    if (item.aiScore == null) continue;
    if (item.aiScore < LOG_MIN_AI_SCORE) {
      const byScore = (low[item.topic] ??= {});
      byScore[item.aiScore] = (byScore[item.aiScore] ?? 0) + 1;
      continue;
    }
    lines.push({
      at,
      run,
      topic: item.topic,
      source: item.sourceId,
      key: hashKey(item.key),
      title: item.title,
      es: item.titleEs !== item.title ? item.titleEs : undefined,
      ai: item.aiScore,
      bonus: bonus(item) || undefined,
      score: item.score,
      outlets: item.sources > 1 ? item.sources : undefined,
      tags: item.tags.length > 0 ? item.tags : undefined,
      out: outcome(item),
    });
  }
  if (lines.length === 0 && Object.keys(low).length === 0) return [];
  return [{ at, run, type: 'run', model, low }, ...lines];
}
