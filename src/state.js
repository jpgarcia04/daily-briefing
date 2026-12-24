// @ts-check
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

/**
 * A scored item kept between hourly runs until the next briefing. Plain JSON.
 * @typedef {object} PoolEntry
 * @property {string} sourceId
 * @property {string} topic
 * @property {boolean} official
 * @property {string} title
 * @property {string} url
 * @property {string | null} publishedAt ISO time
 * @property {string} summary
 * @property {string} [content] Trimmed article text, for the summary pass.
 * @property {string} [publisher]
 * @property {string} key
 * @property {string[]} memberKeys
 * @property {number} sources
 * @property {number} objective
 * @property {number | null} aiScore
 * @property {number} score
 * @property {string} titleEs
 * @property {string} reason
 * @property {string} summaryEs
 * @property {string[]} tags
 * @property {string} scoredAt ISO time
 */

/**
 * What Alfred already delivered or read. Lives in the private data repo.
 * @typedef {object} State
 * @property {2} version
 * @property {string | null} lastBriefing Local date (YYYY-MM-DD) of the last daily briefing.
 * @property {Record<string, string>} sent Hashed item key (see hashKey) -> ISO time it was sent (briefing
 *   or alert). Files written before keys were hashed still hold plain keys: both are read.
 * @property {Record<string, string>} seen Hashed item key (see hashKey) -> ISO time the AI scored it.
 * @property {Record<string, PoolEntry>} pool Scored items waiting for the next briefing.
 * @property {Array<{ title: string, at: string, topic?: string, original?: string }>} recent Stories already
 *   told, so a new outlet does not retell them. `title` is the Spanish headline, `original` the outlet's.
 * @property {{ date: string | null, count: number }} alerts Alert messages sent on a local date.
 * @property {Record<string, string>} failures Source id -> ISO time of its first failure in a row.
 * @property {Record<string, SentMessage>} messages Telegram message id -> what it told, so a reply
 *   to it can be about one of its stories. Kept MESSAGES_DAYS.
 * @property {{ offset: number | null }} telegram First update id not read yet (getUpdates).
 * @property {string | null} muteUntil ISO time until which no alert is sent (the briefing still is).
 * @property {import('./pipeline/learn.js').Learned[]} learned "Aprende algo hoy" pieces already sent
 *   (LEARNED_DAYS), so a subject does not come back.
 * @property {ChatTurn[]} chat The latest chat turns (CHAT_HOURS, at most CHAT_TURNS), so Alfred follows
 *   the conversation.
 */

/** @typedef {{ at: string, role: 'user' | 'alfred', text: string }} ChatTurn */

/**
 * @typedef {object} SentMessage
 * @property {string} at ISO time
 * @property {'briefing' | 'alert' | 'reply'} kind
 * @property {Array<{ title: string, topic: string, url: string, summary?: string, publisher?: string }>} items
 */

/** Longer than any source window (max 30 days), so pruned items never come back. */
export const RETENTION_DAYS = 45;
/** Longer than any topic's max_age_hours, so a seen item is never scored twice. */
export const SEEN_DAYS = 4;
/** The briefing empties the pool every day; this only guards against a briefing that never ran. */
export const POOL_HOURS = 48;
export const RECENT_HOURS = 7 * 24; // a week: a story told on Monday is not news again on Thursday
/** A source failing this long is named in the briefing even if its error usually passes (429/503). */
export const LONG_FAILING_HOURS = 24;
/** A reply to an older message is answered without knowing which story it was about. */
export const MESSAGES_DAYS = 7;
/** Conversation memory: what was said in the last two days, up to ten exchanges. */
export const CHAT_HOURS = 48;
export const CHAT_TURNS = 20;
/** A subject told two years ago can be told again. */
export const LEARNED_DAYS = 730;

/** @returns {State} */
export const emptyState = () => ({
  version: 2,
  lastBriefing: null,
  sent: {},
  seen: {},
  pool: {},
  recent: [],
  alerts: { date: null, count: 0 },
  failures: {},
  messages: {},
  telegram: { offset: null },
  muteUntil: null,
  chat: [],
  learned: [],
});

/** @param {unknown} value */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads the state file (version 1 files are upgraded). A missing file means a fresh
 * start; a corrupt one is an error (better to stop than to resend everything).
 * @param {string} path
 * @returns {Promise<State>}
 */
export async function loadState(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return emptyState();
    throw error;
  }
  const data = JSON.parse(text);
  if (![1, 2].includes(data?.version) || !isRecord(data.sent)) {
    throw new Error(`Unrecognised state file: ${path}`);
  }
  return {
    ...emptyState(),
    lastBriefing: data.lastBriefing ?? null,
    sent: data.sent,
    seen: isRecord(data.seen) ? data.seen : {},
    pool: isRecord(data.pool) ? data.pool : {},
    recent: Array.isArray(data.recent) ? data.recent : [],
    alerts: isRecord(data.alerts) ? { date: data.alerts.date ?? null, count: Number(data.alerts.count) || 0 } : { date: null, count: 0 },
    failures: isRecord(data.failures) ? data.failures : {},
    messages: isRecord(data.messages) ? data.messages : {},
    telegram: { offset: Number.isFinite(data.telegram?.offset) ? data.telegram.offset : null },
    muteUntil: typeof data.muteUntil === 'string' ? data.muteUntil : null,
    chat: Array.isArray(data.chat) ? data.chat : [],
    learned: Array.isArray(data.learned) ? data.learned : [],
  };
}

/**
 * @param {Record<string, string>} map
 * @param {number} cutoff
 */
const since = (map, cutoff) => Object.fromEntries(Object.entries(map).filter(([, iso]) => new Date(iso).getTime() >= cutoff));

/**
 * @param {State} state
 * @param {Date} now
 * @param {number} [days] Retention of `sent`.
 * @returns {State}
 */
export function prune(state, now, days = RETENTION_DAYS) {
  const t = now.getTime();
  return {
    ...state,
    sent: since(state.sent, t - days * 86_400_000),
    seen: since(state.seen, t - SEEN_DAYS * 86_400_000),
    pool: Object.fromEntries(
      Object.entries(state.pool).filter(([, e]) => new Date(e.scoredAt).getTime() >= t - POOL_HOURS * 3_600_000),
    ),
    recent: state.recent.filter((r) => new Date(r.at).getTime() >= t - RECENT_HOURS * 3_600_000),
    messages: Object.fromEntries(
      Object.entries(state.messages).filter(([, m]) => new Date(m.at).getTime() >= t - MESSAGES_DAYS * 86_400_000),
    ),
    muteUntil: state.muteUntil && new Date(state.muteUntil).getTime() > t ? state.muteUntil : null,
    chat: state.chat.filter((c) => new Date(c.at).getTime() >= t - CHAT_HOURS * 3_600_000).slice(-CHAT_TURNS),
    learned: state.learned.filter((l) => new Date(l.at).getTime() >= t - LEARNED_DAYS * 86_400_000),
  };
}

/**
 * @param {State} state
 * @param {string[]} keys
 * @param {Date} now
 * @returns {State}
 */
export function recordSent(state, keys, now) {
  const sent = { ...state.sent };
  for (const key of keys) if (key) sent[hashKey(key)] = now.toISOString();
  return { ...state, sent };
}

/**
 * Short stable id for a key. `seen` and `sent` get thousands of entries, many of them
 * 250-character Google News URLs: hashing keeps the hourly commit small.
 * @param {string} key
 */
export const hashKey = (key) => createHash('sha256').update(key).digest('base64url').slice(0, 16);

/**
 * @param {State} state
 * @param {string[]} keys
 * @param {Date} now
 * @returns {State}
 */
export function recordSeen(state, keys, now) {
  const seen = { ...state.seen };
  for (const key of keys) if (key) seen[hashKey(key)] = now.toISOString();
  return { ...state, seen };
}

/**
 * Everything a run should not hand to the AI again: sent, already read or pooled.
 * @param {State} state
 * @returns {{ has: (key: string) => boolean }}
 */
export function skipSet(state) {
  const plain = new Set([...Object.keys(state.sent), ...Object.values(state.pool).flatMap((e) => e.memberKeys)]);
  return {
    has: (key) => {
      if (plain.has(key)) return true; // pooled, or sent before keys were hashed
      const hashed = hashKey(key);
      return hashed in state.sent || hashed in state.seen;
    },
  };
}

/**
 * @param {State} state
 * @param {Array<string | { title: string, topic?: string, original?: string }>} stories
 * @param {Date} now
 * @returns {State}
 */
export function recordStories(state, stories, now) {
  const at = now.toISOString();
  const added = stories
    .map((s) => (typeof s === 'string' ? { title: s } : s))
    .filter((s) => s.title)
    .map((s) => ({
      title: s.title,
      at,
      ...(s.topic ? { topic: s.topic } : {}),
      ...(s.original && s.original !== s.title ? { original: s.original } : {}),
    }));
  return { ...state, recent: [...state.recent, ...added] };
}

/**
 * Keeps, for each source that failed this run, when its failures in a row started.
 * A source that worked is forgotten; one that was not checked keeps its entry.
 * @param {State} state
 * @param {{ checked: string[], failed: string[] }} run
 * @param {Date} now
 * @returns {State}
 */
export function trackFailures(state, { checked, failed }, now) {
  const failures = { ...state.failures };
  for (const id of checked) if (!failed.includes(id)) delete failures[id];
  for (const id of failed) failures[id] ??= now.toISOString();
  return { ...state, failures };
}

/**
 * Sources failing in a row for at least LONG_FAILING_HOURS.
 * @param {State} state
 * @param {Date} now
 */
export function longFailing(state, now) {
  const cutoff = now.getTime() - LONG_FAILING_HOURS * 3_600_000;
  return Object.entries(state.failures)
    .filter(([, since]) => new Date(since).getTime() <= cutoff)
    .map(([id]) => id);
}

/** @param {Record<string, any>} map */
const sorted = (map) => Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));

/**
 * Writes the state with sorted keys, so git diffs stay small and readable.
 * @param {string} path
 * @param {State} state
 */
export async function saveState(path, state) {
  const out = {
    version: 2,
    lastBriefing: state.lastBriefing,
    alerts: state.alerts,
    sent: sorted(state.sent),
    seen: sorted(state.seen),
    recent: state.recent,
    pool: sorted(state.pool),
    failures: sorted(state.failures),
    messages: state.messages,
    telegram: state.telegram,
    muteUntil: state.muteUntil,
    chat: state.chat,
    learned: state.learned,
  };
  await mkdir(dirname(path), { recursive: true }); // a new data repo has no state/ yet
  // Write and rename: a run that dies halfway never leaves a broken state behind.
  await writeFile(`${path}.tmp`, `${JSON.stringify(out, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

/**
 * @param {State} state
 * @param {import('./pipeline/learn.js').Fact | null} fact
 * @param {Date} now
 * @returns {State}
 */
export function recordLearned(state, fact, now) {
  if (!fact) return state;
  return { ...state, learned: [...state.learned, { title: fact.article, category: fact.category, ...(fact.field ? { field: fact.field } : {}), at: now.toISOString() }] };
}
