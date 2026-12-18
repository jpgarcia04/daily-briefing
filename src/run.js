// @ts-check
// One run of Alfred: decides between the daily briefing and the hourly check, sends the
// messages and works out the state to save. No file or process I/O here (see
// scripts/briefing.js), so every path, including a failed send, can be tested.
import { runBriefing } from './briefing.js';
import { runHourly } from './hourly.js';
import { poolForBriefing } from './pipeline/pool.js';
import { recordSent, recordSeen, recordStories, recordLearned, skipSet, trackFailures, longFailing } from './state.js';
import { shouldSendBriefing, localParts } from './schedule.js';
import { converse, rememberMessages } from './chat.js';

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
 * @property {object[]} log Lines for the private log in the data repo (scores, failing sources, chat).
 * @property {import('./chat.js').Preference[]} preferences Learned in the chat (to save if changed).
 * @property {boolean} preferencesChanged
 */

/**
 * The public step summary must not tell what Alfred follows (the repo is public): a failing
 * source shows as its position and type, and its error as a category. The full line goes
 * to the private log.
 * @param {Source[]} sources
 */
export function publicSourceLabel(sources) {
  const labels = new Map(sources.map((s, i) => [s.id, `#${i + 1} ${s.type}`]));
  /** @param {string} line "id (error)" */
  return (line) => {
    const [, id = '', error = ''] = line.match(/^(\S+)\s*(?:\((.*)\))?$/s) ?? [];
    const status = error.match(/\bHTTP \d{3}\b/)?.[0];
    const kind = status ?? (/fetch failed|ENOTFOUND|ECONN|timeout|aborted|socket/i.test(error) ? 'error de red' : 'otro error');
    return `${labels.get(id) ?? 'fuente'} (${kind})`;
  };
}

/** Provider errors can carry account ids (Groq puts the organisation in its 413/429). @param {string} text */
export const scrubAccount = (text) => text.replace(/\borg_[A-Za-z0-9]+/g, 'org_…');

/**
 * @param {Date} now
 * @param {'hourly' | 'briefing'} run
 * @param {string[]} failed "id (error)" lines
 */
const sourcesLine = (now, run, failed) => (failed.length > 0 ? [{ at: now.toISOString(), run, type: 'sources', failed }] : []);

/**
 * Sends the messages in order and stops at the first failure.
 * @param {string[]} messages
 * @param {(text: string) => Promise<unknown>} send
 * @returns {Promise<{ sent: number, ids: Array<{ id: number, text: string }>, error?: unknown }>}
 */
async function sendAll(messages, send) {
  let sent = 0;
  /** @type {Array<{ id: number, text: string }>} */
  const ids = [];
  try {
    for (const text of messages) {
      const result = /** @type {any} */ (await send(text));
      sent++;
      if (result?.messageId) ids.push({ id: result.messageId, text });
    }
    return { sent, ids };
  } catch (error) {
    return { sent, ids, error };
  }
}

/**
 * @param {object} params
 * @param {'preview' | 'daily' | 'hourly' | 'scheduled'} params.mode
 * @param {Profile} params.profile
 * @param {Source[]} params.sources
 * @param {State} params.state Already pruned.
 * @param {boolean} params.persist False in preview: nothing is remembered.
 * @param {(text: string, options: { silent: boolean, replyTo?: number }) => Promise<unknown>} params.send
 *   Resolves to { messageId } when the message really went to Telegram.
 * @param {import('./chat.js').Preference[]} [params.preferences] Learned in the chat.
 * @param {(offset: number | null) => Promise<{ messages: import('./telegram.js').IncomingMessage[], nextOffset: number | undefined }>} [params.readUpdates]
 *   Reads the user's messages (getUpdates). Without it, or in preview, the chat is not read.
 * @param {(text: string) => Promise<void>} [params.report] Step summary (public: counts and names only).
 * @param {Date} [params.now]
 * @param {NodeJS.ProcessEnv} [params.env]
 * @param {typeof fetch} [params.fetchImpl]
 * @param {(ms: number) => Promise<void>} [params.sleepImpl]
 * @returns {Promise<RunResult>}
 */
export async function runOnce({ mode, profile, sources, state: initial, persist, send, preferences: savedPreferences = [], readUpdates, report = async () => {}, now = new Date(), env, fetchImpl, sleepImpl }) {
  let state = initial;
  let preferences = savedPreferences;
  /** @type {object[]} */
  const chatLog = [];
  // First what the user wrote: a "silencio 2 h" must count for this very hour.
  if (persist && readUpdates) {
    const chat = await converse({
      profile,
      state,
      preferences,
      now,
      readUpdates,
      reply: (text, options) => send(text, options),
      ctx: { env, fetchImpl, sleepImpl },
    });
    state = chat.state;
    preferences = chat.preferences;
    chatLog.push(...chat.log);
    if (chat.read > 0 || chat.errors.length > 0) {
      await report([`## Chat`, '', `- Mensajes tuyos leídos: ${chat.read} · respuestas: ${chat.answered}`, ...chat.errors.map((e) => `- ⚠️ ${scrubAccount(e)}`), ''].join('\n'));
    }
  }
  const preferencesChanged = preferences !== savedPreferences;
  const preferenceTexts = preferences.filter((p) => p.kind !== 'ajuste').map((p) => p.text);
  const style = preferences.filter((p) => p.kind === 'ajuste').map((p) => p.text);

  const { date: today } = localParts(now, profile.timezone);
  const label = publicSourceLabel(sources);

  /** @type {'briefing' | 'hourly'} */
  let task = mode === 'hourly' ? 'hourly' : 'briefing';
  if (mode === 'scheduled') {
    const decision = shouldSendBriefing({ now, timeZone: profile.timezone, briefingTime: profile.briefing_time, lastBriefing: state.lastBriefing });
    task = decision.send ? 'briefing' : 'hourly';
    await report(`Programado: ${decision.send ? 'toca el noticiero' : 'revisión de cada hora'} (${decision.reason})`);
  }

  if (task === 'hourly') {
    const result = await runHourly({ profile, sources, state, preferences: preferenceTexts, style, now, env, fetchImpl, sleepImpl });
    const { stats } = result;
    await report(
      [
        `## Revisión de cada hora`,
        '',
        `- Fuentes: ${stats.sources} (${stats.failedSources.length} con fallo) · noticias recogidas: ${stats.collected}`,
        `- Nuevas: ${stats.fresh + stats.repeats} · repetidas de algo ya conocido (sin IA): ${stats.repeats} · modelo: ${stats.model ?? 'ninguno'}`,
        `- Para ahora: ${stats.alerted}${stats.alerted ? (stats.loud ? ' (con sonido)' : ' (en silencio)') : ''} · ya contadas (frenadas al final): ${stats.retold} · guardadas para el noticiero: ${stats.pooled}`,
        ...(stats.skipped ? [`- Sin aviso: ${stats.skipped}`] : []),
        ...stats.llmErrors.map((e) => `- ⚠️ IA: ${scrubAccount(e)}`),
        ...stats.failedSources.map((f) => `- ❌ ${label(f)}`),
        '',
      ].join('\n'),
    );

    const { sent, ids, error } = await sendAll(result.messages, (text) => send(text, { silent: result.silent }));
    const log = [...chatLog, ...sourcesLine(now, 'hourly', stats.failedSources), ...result.log];
    const status = { sources: stats.sources, failedSources: stats.failedSources.length, model: stats.model };

    let next = trackFailures(recordSeen(state, result.seenKeys, now), stats.sourceIds, now);
    next = { ...next, pool: mergeIntoPool(next.pool, result.poolMerges) };
    if (sent > 0) {
      // Something reached the chat: count it all as told. Losing the rest of a split alert
      // is better than repeating its first part every hour.
      next = recordStories(recordSent(next, result.alertedKeys, now), result.alertedTitles, now);
      const count = (next.alerts.date === today ? next.alerts.count : 0) + sent;
      const pool = { ...next.pool, ...result.pool };
      for (const key of result.alertedKeys) delete pool[key];
      next = { ...next, pool, alerts: { date: today, count } };
      next = rememberMessages(next, ids, result.alertedItems, 'alert', now);
    } else {
      // Nothing was sent (or nothing to send): what would have been alerted waits for the briefing.
      next = { ...next, pool: { ...next.pool, ...result.pool, ...result.alertedPool } };
    }
    return { task, state: persist ? next : null, sent, total: result.messages.length, status, log, preferences, preferencesChanged, ...(error ? { error } : {}) };
  }

  const pool = poolForBriefing(state.pool, profile, now);
  const result = await runBriefing({
    profile,
    sources,
    now,
    pool,
    known: state.recent,
    longFailing: longFailing(state, now),
    preferences: preferenceTexts,
    style,
    alreadySent: skipSet(state),
    learned: state.learned,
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
      `- Ya puntuadas durante el día: ${stats.pooled} · candidatas nuevas para la IA: ${stats.candidates} · repetidas (sin IA): ${stats.repeats} · ya contadas (frenadas al final): ${stats.retold} · partidos: ${stats.matches}`,
      `- Modelo: ${stats.model ?? 'ninguno'} · historias repetidas fusionadas: ${stats.merged}`,
      `- Seleccionadas: ${stats.selected} · mensajes: ${stats.messages}`,
      `- Resúmenes largos: ${stats.summaries.written} de ${stats.summaries.items} (${stats.summaries.models.join(', ') || 'ninguno'}) · repetidas quitadas: ${stats.summaries.dropped} · páginas leídas: ${stats.summaries.pagesRead} · bloqueadas por robots.txt: ${stats.summaries.blocked}`,
      ...(stats.learn ? [`- Aprende algo hoy: ${stats.learn.category ?? 'no salió'}${stats.learn.model ? ` (${stats.learn.model})` : ''}`] : []),
      ...(stats.learn?.errors ?? []).map((e) => `- ⚠️ Aprende algo hoy: ${scrubAccount(e)}`),
      ...stats.llmErrors.map((e) => `- ⚠️ IA: ${scrubAccount(e)}`),
      ...stats.failedSources.map((f) => `- ❌ ${label(f)}`),
      '',
    ].join('\n'),
  );

  const { sent, ids, error } = await sendAll(result.messages, (text) => send(text, { silent: false }));
  const log = [...chatLog, ...sourcesLine(now, 'briefing', stats.failedSources), ...result.log];
  const status = { lastBriefing: now.toISOString(), sources: stats.sources, failedSources: stats.failedSources.length, model: stats.model, selected: stats.selected };

  let next = trackFailures(state, stats.sourceIds, now);
  if (sent > 0) {
    // The briefing counts as delivered as soon as its first part is: a split briefing that
    // failed halfway must not be sent again every hour. It considers the whole pool, so
    // what it did not pick is not carried over.
    next = recordStories(recordSeen(recordSent(next, result.sentKeys, now), result.seenKeys, now), result.sentTitles, now);
    next = { ...next, pool: {}, lastBriefing: today };
    next = recordLearned(next, result.fact, now);
    // The piece goes with the stories, so a reply to it ("cuéntame más") is about it.
    const learnItem = result.fact ? [{ title: result.fact.headline, topic: 'aprende', url: result.fact.url, summaryEs: result.fact.text, publisher: 'Wikipedia' }] : [];
    next = rememberMessages(next, ids, [...result.sentItems, ...learnItem], 'briefing', now);
  }
  // With nothing sent, the pool and lastBriefing stay as they were: the next run tries again.
  return { task, state: persist ? next : null, sent, total: result.messages.length, status, log, preferences, preferencesChanged, ...(error ? { error } : {}) };
}

/**
 * Adds the outlets of repeated stories to the pooled ones (a story gone from the pool
 * meanwhile is skipped).
 * @param {State['pool']} pool
 * @param {Record<string, { memberKeys: string[], sources: number }>} merges
 */
function mergeIntoPool(pool, merges) {
  const out = { ...pool };
  for (const [key, merge] of Object.entries(merges)) {
    const entry = out[key];
    if (!entry) continue;
    out[key] = { ...entry, memberKeys: [...new Set([...entry.memberKeys, ...merge.memberKeys])], sources: entry.sources + merge.sources };
  }
  return out;
}
