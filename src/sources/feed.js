// @ts-check
import { XMLParser } from 'fast-xml-parser';

/**
 * @typedef {object} FeedEntry
 * @property {string} title
 * @property {string} url
 * @property {Date | null} publishedAt
 * @property {string} summary Plain text, trimmed.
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

/** @param {string} html */
function stripHtml(html) {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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

/** @param {any} item @returns {FeedEntry} */
function fromRssItem(item) {
  const link = Array.isArray(item.link) ? item.link[0] : item.link;
  return {
    title: stripHtml(text(item.title)),
    url: text(link) || text(item.guid),
    publishedAt: parseDate(text(item.pubDate) || text(item['dc:date'])),
    summary: stripHtml(text(item.description) || text(item['content:encoded'])).slice(0, 500),
    sourceName: text(item.source) || undefined,
  };
}

/** @param {any} entry @returns {FeedEntry} */
function fromAtomEntry(entry) {
  return {
    title: stripHtml(text(entry.title)),
    url: atomLink(entry.link),
    publishedAt: parseDate(text(entry.published) || text(entry.updated)),
    summary: stripHtml(text(entry.summary) || text(entry.content)).slice(0, 500),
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
