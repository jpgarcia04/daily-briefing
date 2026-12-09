// @ts-check
import { fetchJson } from '../http.js';

/** @typedef {import('../config.js').HackerNewsSource} HackerNewsSource */
/** @typedef {import('./index.js').Item} Item */
/** @typedef {import('./index.js').FetchContext} FetchContext */

const API = 'https://hn.algolia.com/api/v1/search';

/**
 * Official HN search API (Algolia). Returns stories above `min_points`
 * created in the last `window_hours`, with points and comments as signals.
 *
 * @param {HackerNewsSource} source
 * @param {FetchContext & { now?: number }} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchHackerNews(source, ctx = {}) {
  const now = Math.floor((ctx.now ?? Date.now()) / 1000);
  const since = now - source.window_hours * 3600;
  const params = new URLSearchParams({
    tags: 'story',
    numericFilters: `points>=${source.min_points},created_at_i>${since}`,
    hitsPerPage: '50',
  });
  const data = await fetchJson(`${API}?${params}`, { fetchImpl: ctx.fetchImpl });

  return (data.hits ?? [])
    .filter((/** @type {any} */ hit) => hit.title)
    .map((/** @type {any} */ hit) => {
      const hnUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
      return {
        sourceId: source.id,
        topic: source.topic,
        official: source.official,
        title: hit.title,
        url: hit.url || hnUrl,
        publishedAt: hit.created_at ? new Date(hit.created_at) : null,
        summary: '',
        publisher: 'Hacker News',
        extra: { points: hit.points, comments: hit.num_comments, discussionUrl: hnUrl },
      };
    });
}
