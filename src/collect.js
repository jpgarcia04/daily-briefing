// @ts-check
import { pool } from './lib/pool.js';
import { fetchSource, NotImplementedError } from './sources/index.js';

/** @typedef {import('./config.js').Source} Source */
/** @typedef {import('./sources/index.js').Item} Item */
/** @typedef {import('./sources/index.js').FetchContext} FetchContext */

/**
 * @typedef {object} SourceResult
 * @property {Source} source
 * @property {'ok' | 'empty' | 'fail' | 'skipped'} status
 * @property {Item[]} items
 * @property {number} ms
 * @property {string} [error]
 */

const CONCURRENCY = 6;

/** @param {string} url */
function hostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || undefined;
  } catch {
    return undefined;
  }
}

/** @param {unknown} error */
export function errorMessage(error) {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

/**
 * Fetches every enabled source. One failing source never stops the others.
 *
 * @param {Source[]} sources
 * @param {FetchContext} [ctx]
 * @returns {Promise<SourceResult[]>}
 */
export function collectAll(sources, ctx = {}) {
  return pool(
    sources.filter((s) => s.enabled),
    CONCURRENCY,
    async (source) => {
      const start = performance.now();
      try {
        const items = (await fetchSource(source, ctx)).map((item) =>
          item.publisher ? item : { ...item, publisher: source.name ?? hostname(item.url) },
        );
        return {
          source,
          status: items.length > 0 ? 'ok' : 'empty',
          items,
          ms: performance.now() - start,
        };
      } catch (error) {
        return {
          source,
          status: error instanceof NotImplementedError ? 'skipped' : 'fail',
          items: [],
          ms: performance.now() - start,
          error: errorMessage(error),
        };
      }
    },
  );
}
