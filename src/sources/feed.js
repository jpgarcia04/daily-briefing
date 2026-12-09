// @ts-check
import { XMLParser } from 'fast-xml-parser';
import { stripHtml } from '../lib/html.js';

/** Longest text kept per entry for the AI to summarise (full articles in some feeds). */
export const CONTENT_MAX = 4000;
const SUMMARY_MAX = 500;

/**
 * @typedef {object} FeedEntry
 * @property {string} title
 * @property {string} url
 * @property {Date | null} publishedAt
 * @property {string} summary Plain text, trimmed.
 * @property {string} [content] Longer plain text, when the feed carries the full article.
 * @property {number} [related] Outlets listed in a Google News story cluster.
 * @property {string} [sourceName] Publisher name when the feed gives one (Google News does).
 */

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  // Keep entity handling simple and safe: no external entities, no DOCTYPE expansion.
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => ['item', 'entry', 'link'].includes(name),
});

/** @param {unknown} value */
function text(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (typeof value === 'object' && '#text' in value) return text(/** @type {any} */ (value)['#text']);
  return '';
}

/** @param {string} value */
function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Atom entries can have several <link> elements; prefer rel="alternate" (or no rel).
 * @param {any[] | undefined} links
 */
function atomLink(links) {
  if (!links) return '';
  const candidates = links.map((l) => (typeof l === 'string' ? { '@_href': l } : l));
  const alternate =
    candidates.find((l) => !l['@_rel'] || l['@_rel'] === 'alternate') ?? candidates[0];
  return alternate?.['@_href'] ?? '';
}

/**
 * Short summary (the description first) plus the longest text available, when it adds something.
 * @param {string} shortHtml
 * @param {string} longHtml
 */
function texts(shortHtml, longHtml) {
  const short = stripHtml(shortHtml);
  const long = stripHtml(longHtml);
  const summary = (short || long).slice(0, SUMMARY_MAX);
  const full = long.length > short.length ? long : short;
  return { summary, content: full.length > summary.length ? full.slice(0, CONTENT_MAX) : undefined };
}

/**
 * Google News top stories list the outlets covering the story as <li> items.
 * @param {string} html
 */
function relatedCount(html) {
  const n = (html.match(/<li\b/gi) ?? []).length;
  return n >= 2 ? n : undefined;
}

/** @param {any} item @returns {FeedEntry} */
function fromRssItem(item) {
  const link = Array.isArray(item.link) ? item.link[0] : item.link;
  const description = text(item.description);
  return {
    title: stripHtml(text(item.title)),
    url: text(link) || text(item.guid),
    publishedAt: parseDate(text(item.pubDate) || text(item['dc:date'])),
    ...texts(description, text(item['content:encoded'])),
    sourceName: text(item.source) || undefined,
    related: relatedCount(description),
  };
}

/** @param {any} entry @returns {FeedEntry} */
function fromAtomEntry(entry) {
  return {
    title: stripHtml(text(entry.title)),
    url: atomLink(entry.link),
    publishedAt: parseDate(text(entry.published) || text(entry.updated)),
    ...texts(text(entry.summary), text(entry.content)),
  };
}

/**
 * Parses RSS 2.0, RSS 1.0 (RDF) or Atom into a flat list of entries.
 * Throws if the document is not a recognisable feed.
 *
 * @param {string} xml
 * @returns {FeedEntry[]}
 */
export function parseFeed(xml) {
  const doc = parser.parse(xml);
  /** @type {any[] | undefined} */
  let raw;
  /** @type {(x: any) => FeedEntry} */
  let map;

  if (doc.rss?.channel) {
    raw = doc.rss.channel.item ?? [];
    map = fromRssItem;
  } else if (doc['rdf:RDF']) {
    raw = doc['rdf:RDF'].item ?? [];
    map = fromRssItem;
  } else if (doc.feed) {
    raw = doc.feed.entry ?? [];
    map = fromAtomEntry;
  } else {
    throw new Error('Not an RSS or Atom feed');
  }

  return /** @type {any[]} */ (raw).map(map).filter((e) => e.title && e.url);
}
