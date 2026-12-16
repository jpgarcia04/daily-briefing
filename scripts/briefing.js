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
//   --preferences path  what the user asked for in the chat (data repo; created when needed)
//   --log-dir path   private log folder (data repo): one JSON-lines file per day with the scores
//   --dry-run        write the messages to out/briefing.html instead of sending (local only)
import { mkdir, writeFile, appendFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadProfile, loadSources, checkTopics } from '../src/config.js';
import { runOnce } from '../src/run.js';
import { readTelegramConfig, sendMessage, getUpdates } from '../src/telegram.js';
import { parsePreferences, serializePreferences } from '../src/chat.js';
import { loadState, saveState, prune, emptyState } from '../src/state.js';
import { localParts } from '../src/schedule.js';

const STATUS_REFRESH_DAYS = 20;
const LOG_KEEP_DAYS = 90;

const { values } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    profile: { type: 'string', default: 'config/profile.example.yaml' },
    sources: { type: 'string', default: 'config/sources.example.yaml' },
    state: { type: 'string' },
    mode: { type: 'string', default: 'preview' },
    status: { type: 'string' },
    'log-dir': { type: 'string' },
    preferences: { type: 'string' },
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

/**
 * Appends the run's lines to the day's file and deletes files past LOG_KEEP_DAYS.
 * @param {string} dir
 * @param {object[]} lines
 * @param {string} date Local YYYY-MM-DD
 * @param {Date} now
 */
async function writeLog(dir, lines, date, now) {
  await mkdir(dir, { recursive: true });
  if (lines.length > 0) await appendFile(join(dir, `${date}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const cutoff = new Date(now.getTime() - LOG_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const file of await readdir(dir)) {
    const day = file.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1];
    if (day && day < cutoff) await rm(join(dir, file));
  }
}

/** @param {Date} now @param {string} timeZone */
const today = (now, timeZone) => localParts(now, timeZone).date;

try {
  const mode = /** @type {'preview' | 'daily' | 'hourly' | 'scheduled'} */ (values.mode);
  if (!['preview', 'daily', 'hourly', 'scheduled'].includes(mode)) throw new Error(`Unknown --mode ${mode}`);
  if (mode !== 'preview' && !values.state) throw new Error(`--mode ${mode} needs --state`);

  const now = new Date();
  const profile = await loadProfile(values.profile);
  const sources = await loadSources(values.sources);
  checkTopics(profile, sources);
  const state = values.state ? prune(await loadState(values.state), now) : emptyState();
  const dryRun = values['dry-run'];
  const telegram = dryRun ? null : readTelegramConfig(); // fail fast, before spending AI quota

  /** @type {import('../src/chat.js').Preference[]} */
  let preferences = [];
  if (values.preferences) {
    try {
      preferences = parsePreferences(await readFile(values.preferences, 'utf8'));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; // a broken file is an error, not "no preferences"
    }
  }

  /** @type {string[]} */
  const drafts = [];
  const result = await runOnce({
    mode,
    profile,
    sources,
    state,
    now,
    persist: Boolean(mode !== 'preview' && values.state && !dryRun),
    report: summary,
    preferences,
    readUpdates: telegram ? (offset) => getUpdates({ ...telegram, offset: offset ?? undefined }) : undefined,
    send: async (text, { silent, replyTo }) => {
      if (!telegram) return drafts.push(text);
      return sendMessage({ ...telegram, text, parseMode: 'HTML', silent, replyTo });
    },
  });

  if (dryRun) {
    await mkdir('out', { recursive: true });
    await writeFile('out/briefing.html', drafts.join('\n\n<hr>\n\n'));
    console.log('Dry run: messages written to out/briefing.html');
  } else {
    console.log(`Sent ${result.sent} of ${result.total} message(s).`);
  }

  // Saved even when sending failed: the state already says what was and was not delivered,
  // so a failed send neither loses the hour's AI work nor repeats what did go out.
  if (result.state && values.state) {
    await saveState(values.state, result.state);
    const st = result.state;
    console.log(`State saved: ${Object.keys(st.sent).length} sent, ${Object.keys(st.seen).length} read, ${Object.keys(st.pool).length} pooled, ${Object.keys(st.failures).length} sources failing.`);
  }

  if (values.preferences && result.state && result.preferencesChanged) {
    await writeFile(values.preferences, serializePreferences(result.preferences));
    console.log(`Preferences saved: ${result.preferences.length}.`);
  }
  if (values['log-dir'] && result.state) await writeLog(values['log-dir'], result.log, today(now, profile.timezone), now);

  if (result.error) throw result.error;

  if (values.status && !dryRun) {
    const written = await refreshStatus(values.status, result.status, now);
    if (written) console.log('Status file refreshed.');
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  // For the failure notice (scripts/notify-failure.js), which sends it to the private chat.
  await mkdir('out', { recursive: true });
  await writeFile('out/error.txt', `${message}\n`).catch(() => {});
  process.exitCode = 1;
}
