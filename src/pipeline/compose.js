// @ts-check
import { decodeEntities, visibleLength } from '../lib/html.js';
import { addsToTitle } from '../lib/adds.js';

/** @typedef {import('./select.js').Section} Section */

export const TELEGRAM_LIMIT = 4096;
const SAFE_LIMIT = 4000; // a little margin under Telegram's limit

/** @param {string} text */
export function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Plain text from a feed or a model reply, ready for Telegram HTML. Models sometimes
 * answer with HTML entities (&#39;), which would otherwise show up literally.
 * @param {string} text
 */
const plain = (text) => {
  // Some feeds double-encode (&amp;#34;): decode until nothing changes, at most twice.
  let decoded = decodeEntities(text);
  if (/&(#\d+|#x[0-9a-f]+|[a-z]+);/i.test(decoded)) decoded = decodeEntities(decoded);
  return escapeHtml(decoded);
};

/** @param {string} url */
const escapeAttr = (url) => escapeHtml(url).replace(/"/g, '&quot;');

export { visibleLength };

/**
 * @param {Date} date
 * @param {string} timeZone
 * @param {string} name
 */
function header(date, timeZone, name) {
  const hour = Number(new Intl.DateTimeFormat('es-ES', { timeZone, hour: 'numeric', hour12: false }).format(date));
  const greeting = hour < 13 ? 'Buenos días' : hour < 21 ? 'Buenas tardes' : 'Buenas noches';
  const day = new Intl.DateTimeFormat('es-ES', { timeZone, weekday: 'long', day: 'numeric', month: 'long' })
    .format(date)
    .replace(',', '');
  return `🎩 <b>${greeting}${name ? `, ${escapeHtml(name)}` : ''}.</b> Tu noticiero del ${escapeHtml(day)}.`;
}

/**
 * @param {Section} section
 * @returns {string[]} One block per line group (section title, then each entry).
 */
function sectionBlocks(section) {
  const blocks = [`${section.topic.emoji} <b>${escapeHtml(section.topic.label)}</b>`];
  for (const match of section.matches) {
    blocks.push(`• ${plain(match.title)}`);
  }
  for (const item of section.items) blocks.push(`• ${itemLine(item, section.topic.detail)}`);
  return blocks;
}

/**
 * Linked headline, outlet and the line under it.
 * @param {import('./score.js').Scored} item
 * @param {'none' | 'reason' | 'summary'} detail
 */
function itemLine(item, detail) {
  const title = plain(item.titleEs || item.title);
  const linked = item.url ? `<a href="${escapeAttr(item.url)}">${title}</a>` : title;
  const publisher = item.publisher ? ` <i>(${plain(item.publisher)})</i>` : '';
  return `${linked}${publisher}${detailLine(item, detail)}`;
}

/**
 * The message of an hourly check: what is worth seeing now, by section like the briefing.
 * @param {Section[]} sections
 * @param {{ now: Date, timeZone: string }} options
 * @returns {string[]}
 */
export function composeAlert(sections, { now, timeZone }) {
  const time = new Intl.DateTimeFormat('es-ES', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  return splitMessages([`🔔 <b>Para ahora</b> · ${escapeHtml(time)}`, ...sections.map((s) => sectionBlocks(s).join('\n'))]);
}

/**
 * The line under a headline, depending on the topic's `detail` setting.
 * @param {import('./score.js').Scored} item
 * @param {'none' | 'reason' | 'summary'} detail
 */
function detailLine(item, detail) {
  if (detail === 'none') return '';
  // A summary that only says the headline again is left out: the headline is right above it.
  if (detail === 'summary' && item.summaryEs && addsToTitle(item.summaryEs, item.titleEs || item.title)) {
    return `\n   ${plain(item.summaryEs)}`;
  }
  return item.reason ? `\n   ↳ ${plain(item.reason)}` : '';
}

/**
 * @typedef {object} ComposeOptions
 * @property {Date} now
 * @property {string} timeZone
 * @property {string} [name]
 * @property {string[]} [failedSources] Source ids that failed today.
 * @property {string | null} [noAiReason] Set when no AI provider worked.
 * @property {import('./learn.js').Fact | null} [fact] "Aprende algo hoy", at the end.
 */

/**
 * Builds the briefing as one or more Telegram HTML messages, each under the limit.
 * Splits only between entries, never inside one.
 *
 * @param {Section[]} sections
 * @param {ComposeOptions} options
 * @returns {string[]}
 */
export function composeBriefing(sections, { now, timeZone, name, failedSources = [], noAiReason = null, fact = null }) {
  /** @type {string[]} Paragraphs separated by a blank line; entries inside a section by a newline. */
  const parts = [header(now, timeZone, name ?? '')];

  if (noAiReason) {
    parts.push(`⚠️ Hoy sin IA (${escapeHtml(noAiReason)}): ordenado solo por señales y con los titulares originales.`);
  }
  if (sections.length === 0) {
    parts.push('Hoy no hay nada que pase tus filtros. Disfruta del día. 🙂');
  }
  for (const section of sections) {
    parts.push(sectionBlocks(section).join('\n'));
  }
  if (fact) parts.push(learnBlock(fact));
  if (failedSources.length > 0) {
    parts.push(`⚠️ <b>Fuentes con problemas:</b> ${escapeHtml(failedSources.join(', '))}`);
  }

  return splitMessages(parts);
}

/**
 * The "Aprende algo hoy" piece. Its link lets a reply to the message be about it.
 * @param {import('./learn.js').Fact} fact
 */
export function learnBlock(fact) {
  return [
    `🧠 <b>Aprende algo hoy</b> · <i>${plain(fact.category)}</i>`,
    `<b>${plain(fact.headline)}</b>`,
    plain(fact.text),
    `<a href="${escapeAttr(fact.url)}">Más en Wikipedia</a> · contéstame y te cuento más`,
  ].join('\n');
}

/**
 * Packs paragraphs into messages under the limit. A paragraph that does not fit
 * on its own is split by lines.
 * @param {string[]} parts
 * @returns {string[]}
 */
export function splitMessages(parts) {
  /** @type {string[]} */
  const messages = [];
  let current = '';

  /** @param {string} piece @param {string} separator */
  const add = (piece, separator) => {
    const candidate = current ? `${current}${separator}${piece}` : piece;
    if (visibleLength(candidate) <= SAFE_LIMIT) {
      current = candidate;
    } else {
      if (current) messages.push(current);
      current = piece;
    }
  };

  for (const part of parts) {
    if (visibleLength(part) <= SAFE_LIMIT) {
      add(part, '\n\n');
    } else {
      part.split('\n').forEach((line, i) => add(line, i === 0 ? '\n\n' : '\n'));
    }
  }
  if (current) messages.push(current);
  return messages;
}
