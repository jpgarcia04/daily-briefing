// @ts-check
// One run of Alfred: decides between the daily briefing and the hourly check, sends the
// messages and works out the state to save. No file or process I/O here (see
// scripts/briefing.js), so every path, including a failed send, can be tested.
import { runBriefing } from './briefing.js';
import { runHourly } from './hourly.js';
import { poolForBriefing } from './pipeline/pool.js';
import { recordSent, recordSeen, recordStories, skipSet, trackFailures, longFailing } from './state.js';
import { shouldSendBriefing, localParts } from './schedule.js';

/** @typedef {import('./config.js').Profile} Profile */
/** @typedef {import('./config.js').Source} Source */
/** @typedef {import('./state.js').State} State */

/**
 * @typedef {object} RunResult
 * @property {'briefing' | 'hourly'} task
 * @property {State | null} state What to save, or null to leave the saved state as it was.
 * @property {number} sent Messages delivered.
 * @property {number} total Messages composed.
 * @property {Record<string, unknown>} status Counts for the public status file.
 * @property {unknown} [error] Set when sending failed. The state to save already accounts for it.
 */

/**
 * Sends the messages in order and stops at the first failure.
 * @param {string[]} messages
 * @param {(text: string) => Promise<unknown>} send
 */
async function sendAll(messages, send) {
  let sent = 0;
  try {
    for (const text of messages) {
      await send(text);
      sent++;
    }
    return { sent };
  } catch (error) {
    return { sent, error };
  }
}

/**
 * @param {object} params
 * @param {'preview' | 'daily' | 'hourly' | 'scheduled'} params.mode
 * @param {Profile} params.profile
 * @param {Source[]} params.sources
 * @param {State} params.state Already pruned.
 * @param {boolean} params.persist False in preview: nothing is remembered.
 * @param {(text: string, options: { silent: boolean }) => Promise<unknown>} params.send
 * @param {(text: string) => Promise<void>} [params.report] Step summary (public: counts and names only).
 * @param {Date} [params.now]
 * @param {NodeJS.ProcessEnv} [params.env]
 * @param {typeof fetch} [params.fetchImpl]
 * @param {(ms: number) => Promise<void>} [params.sleepImpl]
 * @returns {Promise<RunResult>}
 */
export async function runOnce({ mode, profile, sources, state, persist, send, report = async () => {}, now = new Date(), env, fetchImpl, sleepImpl }) {
  const { date: today } = localParts(now, profile.timezone);

  /** @type {'briefing' | 'hourly'} */
  let task = mode === 'hourly' ? 'hourly' : 'briefing';
  if (mode === 'scheduled') {
    const decision = shouldSendBriefing({ now, timeZone: profile.timezone, briefingTime: profile.briefing_time, lastBriefing: state.lastBriefing });
    task = decision.send ? 'briefing' : 'hourly';
    await report(`Programado: ${decision.send ? 'toca el noticiero' : 'revisión de cada hora'} (${decision.reason})`);
  }

  if (task === 'hourly') {
    const result = await runHourly({ profile, sources, state, now, env, fetchImpl, sleepImpl });
    const { stats } = result;
    await report(
      [
        `## Revisión de cada hora`,
        '',
        `- Fuentes: ${stats.sources} (${stats.failedSources.length} con fallo) · noticias recogidas: ${stats.collected}`,
        `- Nuevas para la IA: ${stats.fresh} · leídas por la IA: ${result.seenKeys.length} · modelo: ${stats.model ?? 'ninguno'}`,
        `- Para ahora: ${stats.alerted}${stats.alerted ? (stats.loud ? ' (con sonido)' : ' (en silencio)') : ''} · guardadas para el noticiero: ${stats.pooled}`,
        ...(stats.skipped ? [`- Sin aviso: ${stats.skipped}`] : []),
        ...stats.llmErrors.map((e) => `- ⚠️ IA: ${e}`),
        ...stats.failedSources.map((f) => `- ❌ ${f}`),
        '',
      ].join('\n'),
    );

    const { sent, error } = await sendAll(result.messages, (text) => send(text, { silent: result.silent }));
    const status = { sources: stats.sources, failedSources: stats.failedSources.length, model: stats.model };

    let next = trackFailures(recordSeen(state, result.seenKeys, now), stats.sourceIds, now);
    if (sent > 0) {
      // Something reached the chat: count it all as told. Losing the rest of a split alert
      // is better than repeating its first part every hour.
      next = recordStories(recordSent(next, result.alertedKeys, now), result.alertedTitles, now);
      const count = (next.alerts.date === today ? next.alerts.count : 0) + sent;
      const pool = { ...next.pool, ...result.pool };
      for (const key of result.alertedKeys) delete pool[key];
      next = { ...next, pool, alerts: { date: today, count } };
    } else {
      // Nothing was sent (or nothing to send): what would have been alerted waits for the briefing.
      next = { ...next, pool: { ...next.pool, ...result.pool, ...result.alertedPool } };
    }
    return { task, state: persist ? next : null, sent, total: result.messages.length, status, ...(error ? { error } : {}) };
  }

  const pool = poolForBriefing(state.pool, profile, now);
  const result = await runBriefing({
    profile,
    sources,
    now,
    pool,
    known: state.recent,
    longFailing: longFailing(state, now),
    alreadySent: skipSet(state),
    env,
    fetchImpl,
    sleepImpl,
  });
  const { stats } = result;
  await report(
    [
      `## Noticiero (${mode})`,
      '',
      `- Fuentes: ${stats.sources} (${stats.failedSources.length} con fallo)`,
      `- Noticias recogidas: ${stats.collected}`,
      `- Ya puntuadas durante el día: ${stats.pooled} · candidatas nuevas para la IA: ${stats.candidates} · partidos: ${stats.matches}`,
      `- Modelo: ${stats.model ?? 'ninguno'} · historias repetidas fusionadas: ${stats.merged}`,
      `- Seleccionadas: ${stats.selected} · mensajes: ${stats.messages}`,
      `- Resúmenes largos: ${stats.summaries.written} de ${stats.summaries.items} (${stats.summaries.models.join(', ') || 'ninguno'}) · repetidas quitadas: ${stats.summaries.dropped} · páginas leídas: ${stats.summaries.pagesRead} · bloqueadas por robots.txt: ${stats.summaries.blocked}`,
      ...stats.llmErrors.map((e) => `- ⚠️ IA: ${e}`),
      ...stats.failedSources.map((f) => `- ❌ ${f}`),
      '',
    ].join('\n'),
  );

  const { sent, error } = await sendAll(result.messages, (text) => send(text, { silent: false }));
  const status = { lastBriefing: now.toISOString(), sources: stats.sources, failedSources: stats.failedSources.length, model: stats.model, selected: stats.selected };

  let next = trackFailures(state, stats.sourceIds, now);
  if (sent > 0) {
    // The briefing counts as delivered as soon as its first part is: a split briefing that
    // failed halfway must not be sent again every hour. It considers the whole pool, so
    // what it did not pick is not carried over.
    next = recordStories(recordSeen(recordSent(next, result.sentKeys, now), result.seenKeys, now), result.sentTitles, now);
    next = { ...next, pool: {}, lastBriefing: today };
  }
  // With nothing sent, the pool and lastBriefing stay as they were: the next run tries again.
  return { task, state: persist ? next : null, sent, total: result.messages.length, status, ...(error ? { error } : {}) };
}
