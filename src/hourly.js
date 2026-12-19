// @ts-check
import { collectAll } from './collect.js';
import { prefilter, isExcluded, topicExcluders } from './pipeline/filter.js';
import { scoreCandidates } from './pipeline/score.js';
import { writeSummaries } from './pipeline/write.js';
import { composeAlert } from './pipeline/compose.js';
import { toPoolEntry, worthPooling } from './pipeline/pool.js';
import { isQuiet, localParts } from './schedule.js';
import { skipSet } from './state.js';
import { splitKnown, keysOf } from './pipeline/known.js';
import { scoreLog } from './scorelog.js';
import { dropRetold } from './pipeline/retold.js';

/** @typedef {import('./config.js').Profile} Profile */
/** @typedef {import('./config.js').Source} Source */
/** @typedef {import('./state.js').State} State */
/** @typedef {import('./state.js').PoolEntry} PoolEntry */
/** @typedef {import('./pipeline/score.js').Scored} Scored */
/** @typedef {import('./pipeline/select.js').Section} Section */

/**
 * @typedef {object} HourlyStats
 * Only counts and names: safe to print in public workflow logs.
 * @property {number} sources
 * @property {string[]} failedSources
 * @property {{ checked: string[], failed: string[] }} sourceIds Source ids, for the failure streaks.
 * @property {number} collected
 * @property {number} fresh New candidates the AI had not read yet.
 * @property {string | null} model
 * @property {string[]} llmErrors
 * @property {number} pooled Items kept for the briefing.
 * @property {number} alerted Items sent now.
 * @property {boolean} loud
 * @property {string} skipped Why nothing was sent, if nothing was.
 * @property {number} repeats Candidates that repeat a known story: not sent to the AI.
 * @property {number} retold About to be alerted, but the last check found them already told.
 */

/**
 * @typedef {object} HourlyResult
 * @property {string[]} messages Alert messages (empty when nothing is worth sending now).
 * @property {boolean} silent Send them without sound.
 * @property {string[]} alertedKeys Keys of what the messages contain.
 * @property {Array<{ title: string, topic: string, original: string }>} alertedTitles
 * @property {Scored[]} alertedItems What the alert messages contain, for the chat (replies to them).
 * @property {string[]} seenKeys Everything the AI read this run.
 * @property {Record<string, PoolEntry>} alertedPool The alerted items as pool entries: they go to
 *   the pool instead if the alert could not be sent.
 * @property {Record<string, PoolEntry>} pool New entries for the pool.
 * @property {Record<string, { memberKeys: string[], sources: number }>} poolMerges Outlets to add
 *   to stories already in the pool (another outlet telling the same story).
 * @property {object[]} log Lines for the private score log.
 * @property {HourlyStats} stats
 */

/**
 * One hourly check: reads what is new since the last runs, has the AI score it,
 * sends at once what is worth seeing now and keeps the rest for the briefing.
 *
 * @param {object} params
 * @param {Profile} params.profile
 * @param {Source[]} params.sources
 * @param {State} params.state
 * @param {string[]} [params.preferences] Learned in the chat, for the scoring prompt.
 * @param {string[]} [params.style] How to write (asked in the chat), for headlines and summaries.
 * @param {NodeJS.ProcessEnv} [params.env]
 * @param {typeof fetch} [params.fetchImpl]
 * @param {Date} [params.now]
 * @param {(ms: number) => Promise<void>} [params.sleepImpl]
 * @returns {Promise<HourlyResult>}
 */
export async function runHourly({ profile, sources, state, preferences = [], style = [], env = process.env, fetchImpl, now = new Date(), sleepImpl }) {
  const alerts = profile.alerts;
  const results = await collectAll(sources, { env, fetchImpl });
  const failed = results.filter((r) => r.status === 'fail');
  const items = results.flatMap((r) => r.items);

  // Skip what was sent, what the AI already read and what is waiting in the pool.
  const { candidates } = prefilter(items, profile, { now: now.getTime(), alreadySent: skipSet(state) });

  /** @type {HourlyResult} */
  const result = {
    messages: [],
    silent: true,
    alertedKeys: [],
    alertedTitles: [],
    alertedItems: [],
    seenKeys: [],
    pool: {},
    alertedPool: {},
    poolMerges: {},
    log: [],
    stats: {
      sources: results.length,
      failedSources: failed.map((r) => `${r.source.id} (${r.error})`),
      sourceIds: { checked: results.map((r) => r.source.id), failed: failed.map((r) => r.source.id) },
      collected: items.length,
      fresh: candidates.length,
      model: null,
      llmErrors: [],
      pooled: 0,
      alerted: 0,
      loud: false,
      skipped: '',
      repeats: 0,
      retold: 0,
    },
  };
  if (candidates.length === 0) {
    result.stats.skipped = 'nada nuevo';
    return result;
  }

  // Another outlet telling a story Alfred already has: no AI needed.
  const { fresh, repeats } = splitKnown(candidates, [
    ...Object.values(state.pool).map((e) => ({ titles: [e.title, e.titleEs], topic: e.topic, key: e.key })),
    ...state.recent.map((r) => ({ titles: [r.title, r.original ?? ''], topic: r.topic })),
  ]);
  result.stats.repeats = repeats.length;
  result.stats.fresh = fresh.length;
  for (const { candidate, known } of repeats) {
    result.seenKeys.push(...keysOf(candidate));
    if (!known.key) continue;
    const merge = (result.poolMerges[known.key] ??= { memberKeys: [], sources: 0 });
    merge.memberKeys.push(...keysOf(candidate));
    merge.sources += candidate.sources;
  }
  if (fresh.length === 0) {
    result.stats.skipped = 'nada nuevo';
    return result;
  }

  const scored = await scoreCandidates(fresh, profile, profile.llm.briefing, {
    env,
    fetchImpl,
    sleepImpl,
    context: {
      preferences,
      style,
      known: [...state.recent, ...Object.values(state.pool).map((e) => ({ title: e.titleEs || e.title, topic: e.topic }))],
    },
  });
  result.stats.model = scored.model;
  result.stats.llmErrors = scored.errors;
  // Without a model nothing is marked as read: the next hour tries again.
  if (!scored.model) {
    result.stats.skipped = 'sin IA';
    return result;
  }
  // Only what a model actually read: the rest (a provider down, time out) is retried next hour.
  result.seenKeys.push(...scored.scoredKeys);

  const { date: today } = localParts(now, profile.timezone);
  const sentToday = state.alerts.date === today ? state.alerts.count : 0;
  const maxAgeMs = alerts.max_age_hours * 3_600_000;
  const perTopic = new Map();
  const excluders = topicExcluders(profile);
  const worthNow = scored.items
    .filter((s) => !isExcluded(s, excluders))
    .filter((s) => s.aiScore != null && s.score >= (profile.topics[s.topic]?.alert_min_score ?? alerts.min_score))
    .filter((s) => s.publishedAt && now.getTime() - s.publishedAt.getTime() <= maxAgeMs)
    .sort((a, b) => b.score - a.score)
    .filter((s) => {
      const n = perTopic.get(s.topic) ?? 0;
      perTopic.set(s.topic, n + 1);
      return n < alerts.max_items_per_topic; // the rest of that topic waits for the briefing
    });

  /** @type {Scored[]} */
  let chosen = [];
  if (!alerts.enabled) result.stats.skipped = 'avisos desactivados';
  // The very first check reads everything from the last hours at once: keep it for the
  // briefing instead of sending a burst of alerts.
  else if (Object.keys(state.seen).length === 0) result.stats.skipped = 'primera revisión: solo guarda';
  else if (worthNow.length === 0) result.stats.skipped = 'nada para ahora';
  else if (state.muteUntil && now.getTime() < new Date(state.muteUntil).getTime()) result.stats.skipped = 'pausa pedida por el chat';
  else if (isQuiet(now, profile.timezone, /** @type {[string, string]} */ (alerts.quiet_hours))) result.stats.skipped = 'horas de silencio';
  else if (sentToday >= alerts.max_per_day) result.stats.skipped = `límite diario (${alerts.max_per_day})`;
  else chosen = worthNow;

  // Last check: another outlet or angle on a story already told (or twice in this alert).
  /** @type {Set<Scored>} */
  const retold = new Set();
  if (chosen.length > 0) {
    const check = await dropRetold(chosen, state.recent, profile, profile.llm.briefing, { env, fetchImpl, sleepImpl });
    result.stats.llmErrors.push(...check.errors.map((e) => `repetidas: ${e}`));
    for (const { item } of check.retold) retold.add(item);
    result.stats.retold = retold.size;
    chosen = check.kept;
    if (chosen.length === 0) result.stats.skipped = 'ya contado';
  }

  if (chosen.length > 0) {
    /** @type {Section[]} */
    const sections = Object.entries(profile.topics)
      .map(([name, topic]) => ({ name, topic, matches: [], items: chosen.filter((c) => c.topic === name) }))
      .filter((s) => s.items.length > 0);
    const written = await writeSummaries(sections, profile, profile.llm.write ?? profile.llm.briefing, { env, fetchImpl, sleepImpl, style });
    result.stats.llmErrors.push(...written.errors.map((e) => `resúmenes: ${e}`));
    const kept = sections.flatMap((s) => s.items);
    result.messages = composeAlert(sections, { now, timeZone: profile.timezone });
    result.alertedKeys = kept.flatMap((i) => i.memberKeys ?? [i.key]);
    result.alertedTitles = kept.map((i) => ({ title: i.titleEs || i.title, topic: i.topic, original: i.title }));
    for (const i of kept) result.alertedPool[i.key] = toPoolEntry(i, now);
    result.alertedItems = kept;
    result.silent = !kept.some((i) => i.score >= alerts.loud_min_score && i.tags.some((t) => alerts.loud_tags.includes(t)));
    result.stats.alerted = kept.length;
    result.stats.loud = !result.silent;
  }

  const alertedKeys = new Set(result.alertedKeys);
  for (const item of scored.items) {
    if (alertedKeys.has(item.key) || retold.has(item) || !worthPooling(item, profile) || isExcluded(item, excluders)) continue;
    result.pool[item.key] = toPoolEntry(item, now);
  }
  result.stats.pooled = Object.keys(result.pool).length;
  result.log = scoreLog({
    run: 'hourly',
    now,
    model: scored.model,
    items: scored.items,
    outcome: (i) => (alertedKeys.has(i.key) ? 'aviso' : retold.has(i) ? 'repetida' : isExcluded(i, excluders) ? 'excluida' : result.pool[i.key] ? 'pool' : 'descartada'),
  });
  return result;
}
