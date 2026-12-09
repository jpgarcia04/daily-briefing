// @ts-check
import { fetchText } from '../http.js';
import { parseFeed } from './feed.js';

/** @typedef {import('../config.js').GoogleNewsSource} GoogleNewsSource */
/** @typedef {import('./index.js').Item} Item */
/** @typedef {import('./index.js').FetchContext} FetchContext */

/**
 * Builds a Google News RSS URL: a search, the front page (`section: top`) or a
 * section such as WORLD. Unofficial and undocumented, so it may break.
 * @param {GoogleNewsSource} source
 */
export function googleNewsUrl(source) {
  const edition = { hl: source.lang, gl: source.country, ceid: `${source.country}:${source.lang}` };
  if (source.section === 'top') return `https://news.google.com/rss?${new URLSearchParams(edition)}`;
  if (source.section) {
    return `https://news.google.com/rss/headlines/section/topic/${source.section}?${new URLSearchParams(edition)}`;
  }
  const q = source.when ? `${source.query} when:${source.when}` : source.query;
  return `https://news.google.com/rss/search?${new URLSearchParams({ q, ...edition })}`;
}

/**
 * Google News titles end with " - Publisher"; split it off when it matches the <source> tag.
 * @param {string} title
 * @param {string | undefined} publisher
 */
export function stripPublisher(title, publisher) {
  if (publisher && title.endsWith(` - ${publisher}`)) {
    return title.slice(0, -(publisher.length + 3)).trim();
  }
  return title;
}

// Google News rate-limits bursts from one IP (HTTP 429), so its requests go
// one at a time with a pause between them, whatever the global concurrency.
const MIN_GAP_MS = 3_000;
let queue = Promise.resolve();

/**
 * Runs `task` after every previously queued Google News request, spaced by `gapMs`.
 * @template T
 * @param {() => Promise<T>} task
 * @param {number} gapMs
 * @returns {Promise<T>}
 */
function serialized(task, gapMs) {
  const run = queue.then(task);
  queue = run
    .catch(() => {})
    .then(() => new Promise((resolve) => setTimeout(resolve, gapMs)));
  return run;
}

/**
 * @param {GoogleNewsSource} source
 * @param {FetchContext & { gapMs?: number, retryDelayMs?: number }} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchGoogleNews(source, ctx = {}) {
  const xml = await serialized(
    () => fetchText(googleNewsUrl(source), { fetchImpl: ctx.fetchImpl, retries: 2, retryDelayMs: ctx.retryDelayMs ?? 10_000 }),
    ctx.gapMs ?? MIN_GAP_MS,
  );
  return parseFeed(xml).map((entry) => ({
    sourceId: source.id,
    topic: source.topic,
    official: source.official,
    title: stripPublisher(entry.title, entry.sourceName),
    url: entry.url,
    publishedAt: entry.publishedAt,
    summary: '',
    publisher: entry.sourceName,
    ...(entry.related ? { extra: { related: entry.related } } : {}),
  }));
}
