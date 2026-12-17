// @ts-check
import { USER_AGENT, fetchText } from '../http.js';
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
  const q = source.when ? `${source.query} when:${source.when}` : (source.query ?? '');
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
export function serialized(task, gapMs = MIN_GAP_MS) {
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

// ---------------------------------------------------------------- article links

const BATCH_EXECUTE = 'https://news.google.com/_/DotsSplashUi/data/batchexecute';
/** Pause between the link lookups, shorter than for feeds: they are few and come after collecting. */
const DECODE_GAP_MS = 1_500;

/**
 * The article id in a Google News link (…/rss/articles/<id>?oc=5 or …/articles/<id>).
 * @param {string} url
 */
export function googleNewsArticleId(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'news.google.com') return null;
    return /^\/(?:rss\/)?(?:articles|read)\/([\w-]+)/.exec(u.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Older ids carry the publisher URL inside (base64 protobuf). Newer ones start with
 * "AU_yqL" once decoded and need the lookup below.
 * @param {string} id
 */
export function urlInsideId(id) {
  let text;
  try {
    text = Buffer.from(id.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1');
  } catch {
    return null;
  }
  if (text.includes('AU_yqL')) return null;
  const found = /https?:\/\/[\x21-\x7e]+/.exec(text)?.[0];
  if (!found) return null;
  // The protobuf length byte of the next field can stick to the end of the URL.
  const clean = found.replace(/[\x00-\x1f\x7f-\xff].*$/s, '');
  try {
    return new URL(clean).href;
  } catch {
    return null;
  }
}

/**
 * Reads the publisher URL out of a batchexecute answer.
 * @param {string} body
 */
export function parseBatchExecute(body) {
  for (const line of body.split('\n')) {
    if (!line.includes('garturlres')) continue;
    try {
      const outer = JSON.parse(line);
      for (const row of outer) {
        if (Array.isArray(row) && row[1] === 'Fbv4je' && typeof row[2] === 'string') {
          const url = JSON.parse(row[2])?.[1];
          if (typeof url === 'string' && /^https?:\/\//.test(url)) return url;
        }
      }
    } catch {
      // keep looking
    }
  }
  // Fallback for a reply laid out differently: the URL right after "garturlres".
  const loose = /garturlres\\?",\\?"(https?:[^"\\]+)/.exec(body)?.[1];
  return loose ?? null;
}

/**
 * The publisher's own URL behind a Google News link, so the article can be read.
 * Unofficial: Google can change it at any time, so every failure returns null and
 * the item keeps the text the feed gave.
 *
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, gapMs?: number }} [ctx]
 * @returns {Promise<string | null>}
 */
export async function resolveGoogleNewsUrl(url, ctx = {}) {
  const id = googleNewsArticleId(url);
  if (!id) return null;
  const inside = urlInsideId(id);
  if (inside) return inside;
  const gapMs = ctx.gapMs ?? DECODE_GAP_MS;
  try {
    const page = await serialized(
      () => fetchText(`https://news.google.com/articles/${id}`, { fetchImpl: ctx.fetchImpl, retries: 0, timeoutMs: 15_000, headers: { accept: 'text/html' } }),
      gapMs,
    );
    const signature = /data-n-a-sg="([^"]+)"/.exec(page)?.[1];
    const timestamp = /data-n-a-ts="([^"]+)"/.exec(page)?.[1];
    if (!signature || !timestamp) return null;
    const request = [
      'garturlreq',
      [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
      id,
      Number(timestamp),
      signature,
    ];
    const body = `f.req=${encodeURIComponent(JSON.stringify([[['Fbv4je', JSON.stringify(request), null, 'generic']]]))}`;
    const answer = await serialized(async () => {
      const res = await (ctx.fetchImpl ?? fetch)(BATCH_EXECUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'user-agent': USER_AGENT },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    }, gapMs);
    return parseBatchExecute(answer);
  } catch {
    return null;
  }
}
