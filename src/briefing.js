// @ts-check
import { collectAll } from './collect.js';
import { prefilter } from './pipeline/filter.js';
import { scoreCandidates } from './pipeline/score.js';
import { selectSections } from './pipeline/select.js';
import { writeSummaries } from './pipeline/write.js';
import { composeBriefing } from './pipeline/compose.js';
import { splitKnown, keysOf } from './pipeline/known.js';
import { scoreLog } from './scorelog.js';
import { dailyFact } from './pipeline/learn.js';
import { dropRetold } from './pipeline/retold.js';

/** @typedef {import('./config.js').Profile} Profile */

/** @param {string | undefined} error */
export const isTemporary = (error) => /\bHTTP (429|503)\b/.test(error ?? '');
/** @typedef {import('./config.js').Source} Source */
/** @typedef {import('./pipeline/score.js').Scored} Scored */

/**
 * @typedef {object} BriefingStats
 * Only counts and names: safe to print in public workflow logs.
 * @property {number} sources
 * @property {string[]} failedSources
 * @property {{ checked: string[], failed: string[] }} sourceIds Source ids, for the failure streaks.
 * @property {number} collected
 * @property {number} candidates
 * @property {number} pooled Items scored earlier by the hourly checks.
 * @property {number} merged Candidates the AI folded into another story.
 * @property {number} matches
 * @property {number} selected
 * @property {string | null} model
 * @property {string[]} llmErrors
 * @property {{ items: number, written: number, dropped: number, pagesRead: number, blocked: number, models: string[] }} summaries
 *   Second pass: summaries rewritten from the full text of the chosen items.
 * @property {number} messages
 * @property {number} repeats Candidates that repeat a known story: not sent to the AI.
 * @property {number} retold Chosen, but the last check found them already told (or twice in the list).
 * @property {{ category: string | null, model: string | null, errors: string[] } | null} learn
 *   "Aprende algo hoy" (null when it is off).
 */

/**
 * Runs the whole pipeline and returns the Telegram messages, without sending them.
 *
 * @param {object} params
 * @param {Profile} params.profile
 * @param {Source[]} params.sources
 * @param {NodeJS.ProcessEnv} [params.env]
 * @param {typeof fetch} [params.fetchImpl]
 * @param {Date} [params.now]
 * @param {{ has: (key: string) => boolean }} [params.alreadySent] Keys to skip: delivered, read by the hourly checks or pooled.
 * @param {Scored[]} [params.pool] Items the hourly checks already scored, waiting for this briefing.
 * @param {Array<string | { title: string, topic?: string, original?: string }>} [params.known] Stories already told (alerts, yesterday's briefing).
 * @param {string[]} [params.preferences] Learned in the chat, for the scoring prompt.
 * @param {string[]} [params.style] How to write (asked in the chat), for headlines and summaries.
 * @param {string[]} [params.longFailing] Sources failing for a long time, even with errors that
 *   usually pass by themselves (429/503): they are named in the message.
 * @param {import('./pipeline/learn.js').Learned[]} [params.learned] "Aprende algo hoy" subjects already sent.
 * @param {() => number} [params.random]
 * @param {(ms: number) => Promise<void>} [params.sleepImpl]
 * @returns {Promise<{ messages: string[], stats: BriefingStats, sentKeys: string[], sentTitles: Array<{ title: string, topic: string, original: string }>, seenKeys: string[], log: object[], sentItems: Scored[], fact: import('./pipeline/learn.js').Fact | null }>}
 */
export async function runBriefing({ profile, sources, env = process.env, fetchImpl, now = new Date(), alreadySent, pool = [], known = [], longFailing = [], preferences = [], style = [], learned = [], random, sleepImpl }) {
  const results = await collectAll(sources, { env, fetchImpl });
  const failed = results.filter((r) => r.status === 'fail');
  const items = results.flatMap((r) => r.items);

  const { candidates, matches } = prefilter(items, profile, { now: now.getTime(), alreadySent });
  // Another outlet telling a story already told or already in the pool: no AI needed. A
  // pooled story gets the outlet (and its key, so it is not read again once sent).
  const byKey = new Map(pool.map((p) => [p.key, p]));
  const { fresh, repeats } = splitKnown(candidates, [
    ...pool.map((p) => ({ titles: [p.title, p.titleEs], topic: p.topic, key: p.key })),
    ...known.map((k) => (typeof k === 'string' ? { titles: [k] } : { titles: [k.title, k.original ?? ''], topic: k.topic })),
  ]);
  for (const { candidate, known: ref } of repeats) {
    const story = ref.key ? byKey.get(ref.key) : undefined;
    if (!story) continue;
    story.memberKeys = [...new Set([...keysOf(story), ...keysOf(candidate)])];
    story.sources += candidate.sources;
  }
  const scored = await scoreCandidates(fresh, profile, profile.llm.briefing, {
    env,
    fetchImpl,
    sleepImpl,
    context: { matches: matches.map((m) => m.title), known, preferences, style },
  });
  // Pooled items were scored earlier in the day: a failing model now does not ruin the briefing.
  const aiUsed = scored.model !== null || pool.length > 0;
  const chosen = selectSections([...pool, ...scored.items], matches, profile, { aiUsed });
  // Last check before writing: a story already told in an alert, or picked twice from the pool.
  const retold = aiUsed
    ? await dropRetold(
        chosen.flatMap((s) => s.items),
        known.map((k) => (typeof k === 'string' ? { title: k } : k)),
        profile,
        profile.llm.briefing,
        { env, fetchImpl, sleepImpl },
      )
    : { kept: [], retold: [], model: null, errors: [] };
  const retoldSet = new Set(retold.retold.map((r) => r.item));
  for (const section of chosen) section.items = section.items.filter((i) => !retoldSet.has(i));
  // If no model could score today, a second call would most likely fail too.
  const written = aiUsed
    ? await writeSummaries(chosen, profile, profile.llm.write ?? profile.llm.briefing, { env, fetchImpl, sleepImpl, style })
    : { items: 0, written: 0, dropped: 0, pagesRead: 0, blocked: 0, models: [], errors: [] };
  // Independent of the news: it runs even when no model could score them.
  const learn = await dailyFact({ profile, history: learned, preferences, ctx: { env, fetchImpl, sleepImpl, random } });
  // A section can lose every item to a repeated story told in another section.
  const sections = chosen.filter((s) => s.items.length > 0 || s.matches.length > 0);

  const noAiReason = !aiUsed && candidates.length > 0 ? 'no respondió ningún modelo' : null;
  const messages = composeBriefing(sections, {
    now,
    timeZone: profile.timezone,
    name: profile.name,
    // A 429/503 (Google News rate limit, a busy server) passes by itself and the next hourly
    // check reads that source again: only a source that is really broken goes in the message.
    failedSources: failed
      .filter((r) => !isTemporary(r.error) || longFailing.includes(r.source.id))
      .map((r) => r.source.id),
    noAiReason,
    fact: learn.fact,
  });

  const sentItems = new Set(sections.flatMap((s) => s.items));
  const selected = sections.flatMap((s) => [
    ...s.matches.filter((m) => m.extra?.kind !== 'next').map((m) => m.key || m.url),
    ...s.items.flatMap((i) => i.memberKeys ?? [i.key]),
  ]);
  return {
    messages,
    fact: learn.fact,
    sentKeys: selected,
    sentItems: [...sentItems],
    // What the AI read now, so the hourly checks after the briefing do not read it again.
    seenKeys: [...scored.scoredKeys, ...repeats.flatMap(({ candidate }) => keysOf(candidate))],
    sentTitles: sections.flatMap((s) => s.items.map((i) => ({ title: i.titleEs || i.title, topic: i.topic, original: i.title }))),
    log: [
      ...scoreLog({
        run: 'briefing',
        now,
        model: scored.model,
        items: [...pool, ...scored.items],
        outcome: (i) => (sentItems.has(i) ? 'noticiero' : retoldSet.has(i) ? 'repetida' : 'descartada'),
      }),
      ...(profile.learn?.enabled
        ? [{ at: now.toISOString(), run: 'briefing', type: 'learn', article: learn.fact?.article ?? null, category: learn.fact?.category ?? null, model: learn.model, errors: learn.errors }]
        : []),
    ],
    stats: {
      sources: results.length,
      failedSources: failed.map((r) => `${r.source.id} (${r.error})`),
      sourceIds: { checked: results.map((r) => r.source.id), failed: failed.map((r) => r.source.id) },
      collected: items.length,
      candidates: fresh.length,
      repeats: repeats.length,
      retold: retoldSet.size,
      pooled: pool.length,
      merged: scored.merged,
      matches: matches.length,
      selected: sections.reduce((n, s) => n + s.items.length + s.matches.length, 0),
      model: scored.model,
      llmErrors: [...scored.errors, ...retold.errors.map((e) => `repetidas: ${e}`), ...written.errors.map((e) => `resúmenes: ${e}`)],
      summaries: {
        items: written.items,
        written: written.written,
        dropped: written.dropped,
        pagesRead: written.pagesRead,
        blocked: written.blocked,
        models: written.models,
      },
      messages: messages.length,
      learn: profile.learn?.enabled ? { category: learn.fact?.category ?? null, model: learn.model, errors: learn.errors } : null,
    },
  };
}
