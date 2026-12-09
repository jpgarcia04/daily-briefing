// @ts-check
import { fetchText } from '../http.js';
import { parseFeed } from './feed.js';

/** @typedef {import('../config.js').RssSource} RssSource */
/** @typedef {import('./index.js').Item} Item */
/** @typedef {import('./index.js').FetchContext} FetchContext */

/**
 * @param {RssSource} source
 * @param {FetchContext} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchRss(source, ctx = {}) {
  const xml = await fetchText(source.url, { fetchImpl: ctx.fetchImpl });
  return parseFeed(xml).map((entry) => ({
    sourceId: source.id,
    topic: source.topic,
    official: source.official,
    title: entry.title,
    url: entry.url,
    publishedAt: entry.publishedAt,
    summary: entry.summary,
    content: entry.content,
    publisher: entry.sourceName,
  }));
}
