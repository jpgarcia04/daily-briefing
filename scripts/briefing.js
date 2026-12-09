// @ts-check
// Builds the briefing and sends it to Telegram.
// Logs only counts and names: workflow logs are public in a public repo.
//
// Usage: node scripts/briefing.js [options]
//   --profile path   profile YAML (default: config/profile.example.yaml)
//   --sources path   sources YAML (default: config/sources.example.yaml)
//   --state path     state JSON; without it nothing is remembered
//   --mode m         preview   send, do not touch the state (default)
//                    daily     send now and record it in the state
//                    scheduled like daily, but only if it is due (time and not sent today)
//   --status path    public status file refreshed every few weeks (keeps the cron alive)
//   --dry-run        write the messages to out/briefing.html instead of sending (local only)
import { mkdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadProfile, loadSources, checkTopics } from '../src/config.js';
import { runBriefing } from '../src/briefing.js';
import { readTelegramConfig, sendMessage } from '../src/telegram.js';
import { loadState, saveState, prune, recordSent, emptyState } from '../src/state.js';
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
  if (!['preview', 'daily', 'scheduled'].includes(mode)) throw new Error(`Unknown --mode ${mode}`);
  if (mode !== 'preview' && !values.state) throw new Error(`--mode ${mode} needs --state`);

  const now = new Date();
  const profile = await loadProfile(values.profile);
  const sources = await loadSources(values.sources);
  checkTopics(profile, sources);
  const state = values.state ? prune(await loadState(values.state), now) : emptyState();

  if (mode === 'scheduled') {
    const decision = shouldSendBriefing({
      now,
      timeZone: profile.timezone,
      briefingTime: profile.briefing_time,
      lastBriefing: state.lastBriefing,
    });
    await summary(`Programado: ${decision.send ? 'toca enviar' : 'no toca'} (${decision.reason})`);
    if (!decision.send) process.exit(0);
  }

  const telegram = values['dry-run'] ? null : readTelegramConfig(); // fail fast, before spending AI quota
  const { messages, stats, sentKeys } = await runBriefing({
    profile,
    sources,
    now,
    alreadySent: new Set(Object.keys(state.sent)),
  });

  await summary(
    [
      `## Noticiero (${mode})`,
      '',
      `- Fuentes: ${stats.sources} (${stats.failedSources.length} con fallo)`,
      `- Noticias recogidas: ${stats.collected}`,
      `- Candidatas para la IA: ${stats.candidates} · partidos: ${stats.matches}`,
      `- Modelo: ${stats.model ?? 'ninguno (sin IA)'} · historias repetidas fusionadas: ${stats.merged}`,
      `- Seleccionadas: ${stats.selected} · mensajes: ${stats.messages}`,
      `- Resúmenes largos: ${stats.summaries.written} de ${stats.summaries.items} (${stats.summaries.models.join(', ') || 'ninguno'}) · repetidas quitadas: ${stats.summaries.dropped} · páginas leídas: ${stats.summaries.pagesRead} · bloqueadas por robots.txt: ${stats.summaries.blocked}`,
      ...stats.llmErrors.map((e) => `- ⚠️ IA: ${e}`),
      ...stats.failedSources.map((f) => `- ❌ ${f}`),
      '',
    ].join('\n'),
  );

  if (!telegram) {
    await mkdir('out', { recursive: true });
    await writeFile('out/briefing.html', messages.join('\n\n<hr>\n\n'));
    console.log('Dry run: messages written to out/briefing.html');
    process.exit(0);
  }

  for (const text of messages) {
    await sendMessage({ ...telegram, text, parseMode: 'HTML' });
  }
  console.log(`Sent ${messages.length} message(s).`);

  // Only remember what was actually delivered: if sending failed we never get here.
  if (mode !== 'preview' && values.state) {
    const { date: today } = localParts(now, profile.timezone);
    await saveState(values.state, { ...recordSent(state, sentKeys, now), lastBriefing: today });
    console.log(`State updated: ${sentKeys.length} new key(s), ${Object.keys(state.sent).length + sentKeys.length} total.`);
  }

  if (values.status) {
    const written = await refreshStatus(
      values.status,
      {
        lastBriefing: now.toISOString(),
        sources: stats.sources,
        failedSources: stats.failedSources.length,
        model: stats.model,
        selected: stats.selected,
      },
      now,
    );
    if (written) console.log('Status file refreshed.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
