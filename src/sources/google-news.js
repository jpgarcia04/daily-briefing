// @ts-check
import { fetchText } from '../http.js';
import { parseFeed } from './feed.js';

/** @typedef {import('../config.js').GoogleNewsSource} GoogleNewsSource */
/** @typedef {import('./index.js').Item} Item */
/** @typedef {import('./index.js').FetchContext} FetchContext */

/**
 * Builds a Google News search RSS URL. Unofficial and undocumented, so it may break.
 * @param {GoogleNewsSource} source
 */
export function googleNewsUrl(source) {
  const q = source.when ? `${source.query} when:${source.when}` : source.query;
  const params = new URLSearchParams({
    q,
    hl: source.lang,
    gl: source.country,
    ceid: `${source.country}:${source.lang}`,
  });
  return `https://news.google.com/rss/search?${params}`;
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
const MIN_GAP_MS = 1_500;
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
 * @param {FetchContext & { gapMs?: number }} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchGoogleNews(source, ctx = {}) {
  const xml = await serialized(
    () => fetchText(googleNewsUrl(source), { fetchImpl: ctx.fetchImpl }),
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
  }));
}
