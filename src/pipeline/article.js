// @ts-check
import { USER_AGENT, fetchText } from '../http.js';
import { stripHtml } from '../lib/html.js';
import { isGoogleNews } from './filter.js';
import { resolveGoogleNewsUrl } from '../sources/google-news.js';

/** @typedef {import('../sources/index.js').Item} Item */

/** Text the feed already gives that is enough to summarise without opening the page. */
export const ENOUGH_TEXT = 1200;
/** Longest article text kept. */
export const ARTICLE_MAX = 6000;

// Pages that add nothing over what the source already gave (API data, link aggregators).
const SKIP_HOSTS = new Set(['news.google.com', 'github.com', 'news.ycombinator.com']);
const ROBOTS_TOKEN = 'daily-briefing';

// ---------------------------------------------------------------- robots.txt (RFC 9309)

/**
 * @typedef {{ allow: boolean, path: string }} RobotsRule
 */

/**
 * Rules of the group that applies to `agent`, or of the `*` group when none names it.
 * @param {string} text
 * @param {string} [agent]
 * @returns {RobotsRule[]}
 */
export function parseRobots(text, agent = ROBOTS_TOKEN) {
  /** @type {Array<{ agents: string[], rules: RobotsRule[] }>} */
  const groups = [];
  /** @type {{ agents: string[], rules: RobotsRule[] } | null} */
  let current = null;
  let lastWasAgent = false;

  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(raw.replace(/#.*/, ''));
    if (!match) continue;
    const field = match[1].toLowerCase();
    const value = match[2];
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if ((field === 'allow' || field === 'disallow') && current) {
      current.rules.push({ allow: field === 'allow', path: value });
    }
  }

  const token = agent.toLowerCase();
  const own = groups.filter((g) => g.agents.includes(token));
  return (own.length > 0 ? own : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
}

/** @param {string} pattern @param {string} path */
function matchesPath(pattern, path) {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}

/**
 * The most specific (longest) matching rule wins; Allow wins a tie. No match: allowed.
 * @param {RobotsRule[]} rules
 * @param {string} path Path plus query string.
 */
export function robotsAllows(rules, path) {
  /** @type {RobotsRule | null} */
  let best = null;
  for (const rule of rules) {
    if (rule.path === '' || !matchesPath(rule.path, path)) continue;
    if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

/**
 * Fetches and caches the rules of one site. Per RFC 9309, a 4xx means no rules;
 * a 5xx or a network error means "assume everything is disallowed".
 * @param {string} origin
 * @param {{ fetchImpl?: typeof fetch, robots?: Map<string, Promise<RobotsRule[]>> }} ctx
 */
function robotsFor(origin, ctx) {
  const cache = ctx.robots ?? new Map();
  let rules = cache.get(origin);
  if (!rules) {
    rules = (async () => {
      try {
        const res = await (ctx.fetchImpl ?? fetch)(`${origin}/robots.txt`, {
          headers: { 'user-agent': USER_AGENT },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return parseRobots(await res.text());
        if (res.status >= 400 && res.status < 500) return [];
      } catch {
        // fall through
      }
      return [{ allow: false, path: '/' }];
    })();
    cache.set(origin, rules);
  }
  return rules;
}

// ---------------------------------------------------------------- article text

/**
 * `articleBody` from the page's JSON-LD, which most news sites publish.
 * @param {string} html
 */
export function jsonLdBody(html) {
  let best = '';
  for (const match of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const stack = [JSON.parse(match[1].trim())];
      while (stack.length > 0) {
        const node = stack.pop();
        if (Array.isArray(node)) stack.push(...node);
        else if (node && typeof node === 'object') {
          if (typeof node.articleBody === 'string' && node.articleBody.length > best.length) best = node.articleBody;
          stack.push(...Object.values(node).filter((v) => v && typeof v === 'object'));
        }
      }
    } catch {
      // broken JSON-LD is common; ignore it
    }
  }
  return stripHtml(best);
}

/**
 * Main text of an article page, without dependencies: JSON-LD articleBody when there is
 * one, else the paragraphs of the <article> (or <main>) with most text, else the meta description.
 * @param {string} html
 */
export function extractArticle(html) {
  const fromLd = jsonLdBody(html);
  if (fromLd.length >= 400) return fromLd.slice(0, ARTICLE_MAX);

  const doc = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ');

  /** @param {string} region */
  const paragraphs = (region) =>
    [...region
      .replace(/<(nav|header|footer|aside|form|figure|button)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .matchAll(/<(p|li)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)]
      .map((m) => stripHtml(m[2]))
      .filter((t) => t.length >= 40)
      .join('\n');

  const regions = [...doc.matchAll(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)].map((m) => paragraphs(m[2]));
  const text = regions.sort((a, b) => b.length - a.length)[0] || paragraphs(doc);
  if (text.length >= 200) return text.slice(0, ARTICLE_MAX);

  const meta =
    /<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]+content=["']([^"']*)["']/i.exec(html) ??
    /<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["'](?:og:description|description)["']/i.exec(html);
  const description = meta ? stripHtml(meta[1]) : '';
  return (description.length > text.length ? description : text).slice(0, ARTICLE_MAX);
}

/**
 * @typedef {object} ArticleText
 * @property {string} text
 * @property {'feed' | 'page' | 'blocked'} from Where the text came from ("blocked": robots.txt said no).
 */

/**
 * The best text available to summarise an item: what the feed gave if it is enough,
 * otherwise the article page (behind the Google News redirect, for its links), when
 * robots.txt allows it. Never throws.
 *
 * @param {Item} item
 * @param {{ fetchImpl?: typeof fetch, robots?: Map<string, Promise<RobotsRule[]>>, resolveImpl?: typeof resolveGoogleNewsUrl }} [ctx]
 * @returns {Promise<ArticleText>}
 */
export async function readArticle(item, ctx = {}) {
  const own = item.content || item.summary || '';
  if (own.length >= ENOUGH_TEXT) return { text: own, from: 'feed' };
  // Google News only links to its own redirect: find the publisher's page behind it.
  const target = isGoogleNews(item) ? await (ctx.resolveImpl ?? resolveGoogleNewsUrl)(item.url, { fetchImpl: ctx.fetchImpl }) : item.url;
  if (!target) return { text: own, from: 'feed' };
  let url;
  try {
    url = new URL(target);
  } catch {
    return { text: own, from: 'feed' };
  }
  if (!/^https?:$/.test(url.protocol) || SKIP_HOSTS.has(url.hostname.replace(/^www\./, ''))) {
    return { text: own, from: 'feed' };
  }
  try {
    const rules = await robotsFor(url.origin, ctx);
    if (!robotsAllows(rules, url.pathname + url.search)) return { text: own, from: 'blocked' };
    const html = await fetchText(url.href, {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: 15_000,
      retries: 0,
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    const text = extractArticle(html);
    if (text.length > own.length) return { text, from: 'page' };
  } catch {
    // paywall, 403, timeout...: keep what the feed gave
  }
  return { text: own, from: 'feed' };
}
