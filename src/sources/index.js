// @ts-check
import { fetchRss } from './rss.js';
import { fetchGoogleNews } from './google-news.js';

/**
 * Normalised news item produced by every source type.
 * @typedef {object} Item
 * @property {string} sourceId
 * @property {string} topic
 * @property {boolean} official
 * @property {string} title
 * @property {string} url
 * @property {Date | null} publishedAt
 * @property {string} summary
 * @property {string} [publisher]
 */

/**
 * @typedef {object} FetchContext
 * @property {typeof fetch} [fetchImpl]
 * @property {NodeJS.ProcessEnv} [env]
 */

/** @typedef {import('../config.js').Source} Source */

/**
 * Source type -> fetcher. A type listed in the config schema but missing here
 * is reported as "not implemented yet" instead of failing.
 * @type {Partial<Record<Source['type'], (source: any, ctx?: FetchContext) => Promise<Item[]>>>}
 */
export const fetchers = {
  rss: fetchRss,
  google_news: fetchGoogleNews,
};

/**
 * @param {Source} source
 * @param {FetchContext} [ctx]
 * @returns {Promise<Item[]>}
 */
export function fetchSource(source, ctx) {
  const fetcher = fetchers[source.type];
  if (!fetcher) {
    throw new NotImplementedError(`Source type "${source.type}" is not implemented yet`);
  }
  return fetcher(source, ctx);
}

export class NotImplementedError extends Error {}
