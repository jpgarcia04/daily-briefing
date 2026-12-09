// @ts-check

/** @typedef {import('./score.js').Scored} Scored */
/** @typedef {import('../state.js').PoolEntry} PoolEntry */
/** @typedef {import('../config.js').Profile} Profile */

/** Article text kept per pooled item: enough for the summary pass, small enough to commit hourly. */
export const POOL_CONTENT_MAX = 1500;

/**
 * Whether a scored item could still make the briefing: worth keeping until 13:00.
 * @param {Scored} item
 * @param {Profile} profile
 */
export function worthPooling(item, profile) {
  const topic = profile.topics[item.topic];
  if (!topic || item.aiScore == null) return false;
  return item.score >= topic.threshold - 1 || item.tags.some((t) => topic.always_tags.includes(t));
}

/**
 * @param {Scored} item
 * @param {Date} now
 * @returns {PoolEntry}
 */
export function toPoolEntry(item, now) {
  return {
    sourceId: item.sourceId,
    topic: item.topic,
    official: item.official,
    title: item.title,
    url: item.url,
    publishedAt: item.publishedAt ? item.publishedAt.toISOString() : null,
    summary: item.summary,
    ...(item.content ? { content: item.content.slice(0, POOL_CONTENT_MAX) } : {}),
    ...(item.publisher ? { publisher: item.publisher } : {}),
    key: item.key,
    memberKeys: item.memberKeys ?? [item.key],
    sources: item.sources,
    objective: item.objective,
    aiScore: item.aiScore,
    score: item.score,
    titleEs: item.titleEs,
    reason: item.reason,
    summaryEs: item.summaryEs,
    tags: item.tags,
    scoredAt: now.toISOString(),
  };
}

/**
 * @param {PoolEntry} entry
 * @returns {Scored}
 */
export function fromPoolEntry(entry) {
  const { scoredAt, publishedAt, ...rest } = entry;
  return { ...rest, publishedAt: publishedAt ? new Date(publishedAt) : null };
}

/**
 * Pooled items still fresh enough for their topic.
 * @param {Record<string, PoolEntry>} pool
 * @param {Profile} profile
 * @param {Date} now
 * @returns {Scored[]}
 */
export function poolForBriefing(pool, profile, now) {
  return Object.values(pool)
    .map(fromPoolEntry)
    .filter((item) => {
      const topic = profile.topics[item.topic];
      if (!topic || !item.publishedAt) return false;
      return (now.getTime() - item.publishedAt.getTime()) / 3_600_000 <= topic.max_age_hours;
    });
}
