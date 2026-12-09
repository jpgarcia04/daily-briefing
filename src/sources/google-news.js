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

/**
 * @param {GoogleNewsSource} source
 * @param {FetchContext} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchGoogleNews(source, ctx = {}) {
  const xml = await fetchText(googleNewsUrl(source), { fetchImpl: ctx.fetchImpl });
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
