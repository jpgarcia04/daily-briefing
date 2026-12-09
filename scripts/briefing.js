// @ts-check
// Alfred's entry point: the daily briefing and the hourly check, sent to Telegram.
// Logs only counts and names: workflow logs are public in a public repo.
//
// Usage: node scripts/briefing.js [options]
//   --profile path   profile YAML (default: config/profile.example.yaml)
//   --sources path   sources YAML (default: config/sources.example.yaml)
//   --state path     state JSON; without it nothing is remembered
//   --mode m         preview   briefing now, do not touch the state (default)
//                    daily     briefing now, recorded in the state
//                    hourly    hourly check now: send what is worth seeing, pool the rest
//                    scheduled the briefing if it is due (time and not sent today), else the hourly check
//   --status path    public status file refreshed every few weeks (keeps the cron alive)
//   --dry-run        write the messages to out/briefing.html instead of sending (local only)
import { mkdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadProfile, loadSources, checkTopics } from '../src/config.js';
import { runBriefing } from '../src/briefing.js';
import { runHourly } from '../src/hourly.js';
import { poolForBriefing } from '../src/pipeline/pool.js';
import { readTelegramConfig, sendMessage } from '../src/telegram.js';
import { loadState, saveState, prune, recordSent, recordSeen, recordStories, emptyState, skipSet } from '../src/state.js';
import { shouldSendBriefing, localParts } from '../src/schedule.js';

const STATUS_REFRESH_DAYS = 20;

const { values } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    profile: { type: 'string', default: 'config/profile.example.yaml' },
    sources: { type: 'string', default: 'config/sources.example.yaml' },
    state: { type: 'string' },
    mode: { type: 'string', default: 'preview' },
    status: { type: 'string' },
  },
});

/** @param {string} text */
async function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

/**
 * Rewrites the public status file only when it is old, so the repo gets a
 * commit every few weeks (GitHub disables crons after 60 days without activity).
 * Contains counts only.
 * @param {string} path
 * @param {Record<string, unknown>} status
 * @param {Date} now
 */
async function refreshStatus(path, status, now) {
  try {
    const current = JSON.parse(await readFile(path, 'utf8'));
    const age = now.getTime() - new Date(current.updated).getTime();
    if (age < STATUS_REFRESH_DAYS * 86_400_000) return false;
  } catch {
    // missing or unreadable: write it
  }
  await mkdir(path.split('/').slice(0, -1).join('/') || '.', { recursive: true });
  await writeFile(path, `${JSON.stringify({ updated: now.toISOString(), ...status }, null, 2)}\n`);
  return true;
}

try {
  const mode = values.mode;
  if (!['preview', 'daily', 'hourly', 'scheduled'].includes(mode)) throw new Error(`Unknown --mode ${mode}`);
  if (mode !== 'preview' && !values.state) throw new Error(`--mode ${mode} needs --state`);

  const now = new Date();
  const profile = await loadProfile(values.profile);
  const sources = await loadSources(values.sources);
  checkTopics(profile, sources);
  let state = values.state ? prune(await loadState(values.state), now) : emptyState();
  const save = mode !== 'preview' && values.state;
  const { date: today } = localParts(now, profile.timezone);

  let task = mode === 'hourly' ? 'hourly' : 'briefing';
  if (mode === 'scheduled') {
    const decision = shouldSendBriefing({
      now,
      timeZone: profile.timezone,
      briefingTime: profile.briefing_time,
      lastBriefing: state.lastBriefing,
    });
    task = decision.send ? 'briefing' : 'hourly';
    await summary(`Programado: ${decision.send ? 'toca el noticiero' : 'revisión de cada hora'} (${decision.reason})`);
  }

  const telegram = values['dry-run'] ? null : readTelegramConfig(); // fail fast, before spending AI quota

  /** @type {string[]} */
  let messages;
  let silent = false;
  /** @type {Record<string, unknown>} */
  let status;

  if (task === 'hourly') {
    const result = await runHourly({ profile, sources, state, now });
    const { stats } = result;
    messages = result.messages;
    silent = result.silent;
    status = { sources: stats.sources, failedSources: stats.failedSources.length, model: stats.model };
    await summary(
      [
        `## Revisión de cada hora`,
        '',
        `- Fuentes: ${stats.sources} (${stats.failedSources.length} con fallo) · noticias recogidas: ${stats.collected}`,
        `- Nuevas para la IA: ${stats.fresh} · modelo: ${stats.model ?? 'ninguno'}`,
        `- Para ahora: ${stats.alerted}${stats.alerted ? (stats.loud ? ' (con sonido)' : ' (en silencio)') : ''} · guardadas para el noticiero: ${stats.pooled}`,
        ...(stats.skipped ? [`- Sin aviso: ${stats.skipped}`] : []),
        ...stats.llmErrors.map((e) => `- ⚠️ IA: ${e}`),
        ...stats.failedSources.map((f) => `- ❌ ${f}`),
        '',
      ].join('\n'),
    );
    state = recordSeen(state, result.seenKeys, now);
    state = { ...state, pool: { ...state.pool, ...result.pool } };
    if (messages.length > 0) {
      state = recordStories(recordSent(state, result.alertedKeys, now), result.alertedTitles, now);
      const count = (state.alerts.date === today ? state.alerts.count : 0) + messages.length;
      state = { ...state, alerts: { date: today, count } };
      for (const key of result.alertedKeys) delete state.pool[key];
    }
  } else {
    const pool = poolForBriefing(state.pool, profile, now);
    const result = await runBriefing({
      profile,
      sources,
      now,
      pool,
      known: state.recent.map((r) => r.title),
      alreadySent: skipSet(state),
    });
    const { stats } = result;
    messages = result.messages;
    status = { lastBriefing: now.toISOString(), sources: stats.sources, failedSources: stats.failedSources.length, model: stats.model, selected: stats.selected };
    await summary(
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
    // The briefing considers the whole pool: what it did not pick is not carried over.
    state = recordStories(recordSeen(recordSent(state, result.sentKeys, now), result.seenKeys, now), result.sentTitles, now);
    state = { ...state, pool: {}, lastBriefing: today };
  }

  if (!telegram) {
    await mkdir('out', { recursive: true });
    await writeFile('out/briefing.html', messages.join('\n\n<hr>\n\n'));
    console.log('Dry run: messages written to out/briefing.html');
    process.exit(0);
  }

  for (const text of messages) {
    await sendMessage({ ...telegram, text, parseMode: 'HTML', silent });
  }
  console.log(`Sent ${messages.length} message(s).`);

  // Only remember what was actually delivered: if sending failed we never get here.
  if (save) {
    await saveState(values.state, state);
    console.log(`State saved: ${Object.keys(state.sent).length} sent, ${Object.keys(state.seen).length} read, ${Object.keys(state.pool).length} pooled.`);
  }

  if (values.status) {
    const written = await refreshStatus(values.status, status, now);
    if (written) console.log('Status file refreshed.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
