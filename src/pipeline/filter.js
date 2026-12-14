// @ts-check

/** @typedef {import('../sources/index.js').Item} Item */
/** @typedef {import('../config.js').Profile} Profile */

/**
 * A news item after grouping: one representative plus how many outlets tell the same story.
 * `memberKeys` holds the keys of every item in the group, so none of them comes back tomorrow.
 * @typedef {Item & { sources: number, objective: number, key: string, memberKeys: string[] }} Candidate
 */

const HOUR = 3_600_000;

const STOPWORDS = new Set(
  (
    'el la los las un una unos unas de del al a en y o que con por para sus su se es lo como mas pero ' +
    'the a an of to in on for and or with by from at is are its as be this that new after over'
  ).split(' '),
);

/** @param {string} title */
export function titleTokens(title) {
  return new Set(
    title
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

/**
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
export function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

/** @param {string} text */
const fold = (text) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

/**
 * Builds a matcher for a topic's `exclude` list: whole words or phrases, accents and
 * case ignored, `*` standing for any letters ("*basket" matches "Solobasket").
 * @param {string[]} words
 * @returns {(text: string) => boolean}
 */
export function excludeMatcher(words) {
  const patterns = words
    .map((w) => fold(w).trim())
    .filter(Boolean)
    .map((w) =>
      w
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
        .join('[\\p{L}\\p{N}]*'),
    );
  if (patterns.length === 0) return () => false;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${patterns.join('|')})(?![\\p{L}\\p{N}])`, 'u');
  return (text) => re.test(fold(text));
}

/**
 * One matcher per topic, from each topic's `exclude` list.
 * @param {Profile} profile
 * @returns {Map<string, (text: string) => boolean>}
 */
export function topicExcluders(profile) {
  return new Map(Object.entries(profile.topics).map(([name, t]) => [name, excludeMatcher(t.exclude ?? [])]));
}

/**
 * Whether an item (raw or already scored) hits its topic's exclude list. Scored items
 * are checked on the AI's Spanish title and summary too, which often name the sport.
 * @param {Item & { titleEs?: string, summaryEs?: string }} item
 * @param {Map<string, (text: string) => boolean>} excluders
 */
export function isExcluded(item, excluders) {
  const text = [item.title, item.titleEs, item.summary, item.summaryEs, item.publisher].filter(Boolean).join('\n');
  return excluders.get(item.topic)?.(text) ?? false;
}

/** @param {string} url */
export function canonicalUrl(url) {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$|oc$)/.test(key)) u.searchParams.delete(key);
    }
    return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/$/, '')}${u.search}`;
  } catch {
    return url;
  }
}

/** @param {Item} item */
export const isGoogleNews = (item) => item.url.includes('news.google.com/');

/**
 * Prefer official, direct (non Google News) links and items with text to summarise.
 * @param {Item} item
 */
export const representativeScore = (item) =>
  (item.official ? 4 : 0) + (isGoogleNews(item) ? 0 : 2) + (item.summary ? 1 : 0) + (item.content ? 1 : 0);

/**
 * Groups items that tell the same story (same URL, or titles sharing >= `similarity`
 * of their words) within each topic.
 *
 * @param {Item[]} items
 * @param {number} [similarity]
 * @returns {Array<{ items: Item[] }>}
 */
export function groupDuplicates(items, similarity = 0.6) {
  /** @type {Array<{ items: Item[], tokens: Set<string>, urls: Set<string>, topic: string }>} */
  const groups = [];
  for (const item of items) {
    const tokens = titleTokens(item.title);
    const url = canonicalUrl(item.url);
    const group = groups.find(
      (g) =>
        g.topic === item.topic &&
        (g.urls.has(url) || (tokens.size >= 3 && g.tokens.size >= 3 && jaccard(tokens, g.tokens) >= similarity)),
    );
    if (group) {
      group.items.push(item);
      group.urls.add(url);
    } else {
      groups.push({ items: [item], tokens, urls: new Set([url]), topic: item.topic });
    }
  }
  return groups;
}

/**
 * Objective importance, before any AI: official source, how many outlets
 * tell the story, Hacker News points and freshness.
 * @param {Item} item
 * @param {number} outlets
 * @param {number} now
 * @param {number} maxAgeHours
 */
export function objectiveScore(item, outlets, now, maxAgeHours) {
  const points = Number(item.extra?.points ?? 0);
  const ageHours = item.publishedAt ? (now - item.publishedAt.getTime()) / HOUR : maxAgeHours;
  return (
    (item.official ? 2 : 0) +
    Math.min(outlets - 1, 4) * 1.5 +
    Math.min(points / 200, 3) +
    Math.max(0, 1 - ageHours / maxAgeHours)
  );
}

/**
 * From everything collected to a short list per topic for the AI.
 * Football match items are returned apart: they skip the AI.
 *
 * @param {Item[]} items
 * @param {Profile} profile
 * @param {{ now?: number, alreadySent?: { has: (key: string) => boolean } }} [options]
 * @returns {{ candidates: Candidate[], matches: Item[] }}
 */
export function prefilter(items, profile, { now = Date.now(), alreadySent = new Set() } = {}) {
  /** @type {Item[]} */
  const matches = [];
  /** @type {Item[]} */
  const news = [];
  // A match between two followed teams comes from both team sources.
  const matchKeys = new Set();
  const excluders = topicExcluders(profile);

  for (const item of items) {
    const key = item.key || item.url;
    // The next match is a reminder: it shows in every briefing until it is played.
    if (alreadySent.has(key) && item.extra?.kind !== 'next') continue;
    const topic = profile.topics[item.topic];
    if (!topic) continue;

    if (item.extra?.kind === 'next' || item.extra?.kind === 'last') {
      if (matchKeys.has(key)) continue;
      matchKeys.add(key);
      const hoursFromNow = item.publishedAt ? (item.publishedAt.getTime() - now) / HOUR : NaN;
      if (item.extra.kind === 'last' && hoursFromNow >= -36) matches.push(item);
      if (item.extra.kind === 'next' && hoursFromNow <= 7 * 24) matches.push(item);
      continue;
    }
    if (item.extra?.kind === 'live') continue;

    if (!item.publishedAt) continue; // undated items would come back every day
    // Off-topic words (another sport in the football section...): out before the AI.
    if (isExcluded(item, excluders)) continue;
    const ageHours = (now - item.publishedAt.getTime()) / HOUR;
    if (ageHours > topic.max_age_hours || ageHours < -1) continue;
    news.push(item);
  }

  /** @type {Candidate[]} */
  const grouped = groupDuplicates(news).map(({ items: group }) => {
    const best = [...group].sort((a, b) => representativeScore(b) - representativeScore(a))[0];
    // A Google News front-page story lists the outlets covering it: that counts too.
    const related = Math.max(0, ...group.map((i) => Number(i.extra?.related ?? 0)));
    const outlets = Math.max(new Set(group.map((i) => i.publisher || i.sourceId)).size, related);
    const official = group.some((i) => i.official);
    const maxAge = profile.topics[best.topic].max_age_hours;
    const merged = { ...best, official };
    return {
      ...merged,
      key: best.key || best.url,
      memberKeys: [...new Set(group.map((i) => i.key || i.url))],
      sources: outlets,
      objective: objectiveScore(merged, outlets, now, maxAge),
    };
  });

  /** @type {Candidate[]} */
  const candidates = [];
  for (const [name, topic] of Object.entries(profile.topics)) {
    candidates.push(
      ...grouped
        .filter((c) => c.topic === name)
        .sort((a, b) => b.objective - a.objective)
        .slice(0, topic.prefilter_cap),
    );
  }
  return { candidates, matches };
}
