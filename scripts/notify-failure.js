// @ts-check
// Tells the private Telegram chat that Alfred's workflow failed. Runs from the workflow
// with `if: failure()`. Not every failure: the first one of a streak, then one every
// NOTIFY_EVERY failed runs in a row (about every few hours), so a broken token or a typo
// in the config does not ping every hour. No dependencies: it must work even when
// `npm ci` is what failed.
//
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, GITHUB_TOKEN (actions: read),
// GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL, WORKFLOW_FILE (e.g. briefing.yml).
// Reads the error from out/error.txt when scripts/briefing.js wrote one.
import { readFile } from 'node:fs/promises';
import { sendMessage, readTelegramConfig } from '../src/telegram.js';
import { escapeHtml } from '../src/pipeline/compose.js';

export const NOTIFY_EVERY = 6;

/**
 * Failed runs in a row before this one, newest first. Cancelled runs are ignored.
 * @param {Array<{ id: number, conclusion: string | null }>} runs Completed runs, newest first.
 * @param {number} currentId
 */
export function failureStreak(runs, currentId) {
  let streak = 0;
  for (const run of runs) {
    if (run.id === currentId || run.conclusion === 'cancelled' || run.conclusion === 'skipped') continue;
    if (run.conclusion !== 'failure') break;
    streak++;
  }
  return streak;
}

/** @param {number} streak Failures before this one. */
export const shouldNotify = (streak) => streak === 0 || (streak + 1) % NOTIFY_EVERY === 0;

/**
 * @param {{ error: string, streak: number | null, runUrl: string }} params
 */
export function failureMessage({ error, streak, runUrl }) {
  const lines = ['⚠️ <b>Alfred ha fallado</b>'];
  lines.push(error ? escapeHtml(error.trim().slice(0, 500)) : 'Falló un paso antes de empezar (descarga del repo de datos, instalación o configuración).');
  if (streak) lines.push(`Lleva ${streak + 1} ejecuciones seguidas fallando.`);
  lines.push(`<a href="${escapeHtml(runUrl)}">Ver la ejecución</a>`);
  return lines.join('\n');
}

async function main() {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY ?? '';
  const runId = Number(env.GITHUB_RUN_ID);
  const runUrl = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${repo}/actions/runs/${runId}`;

  /** @type {number | null} */
  let streak = null;
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${env.WORKFLOW_FILE ?? 'briefing.yml'}/runs?status=completed&per_page=50`,
      { headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15_000) },
    );
    if (response.ok) streak = failureStreak((await response.json()).workflow_runs ?? [], runId);
  } catch {
    // Without the history, notify: better one message too many than a silent outage.
  }
  if (streak != null && !shouldNotify(streak)) {
    console.log(`Failure ${streak + 1} in a row: no notice this time.`);
    return;
  }

  const error = await readFile('out/error.txt', 'utf8').catch(() => '');
  await sendMessage({ ...readTelegramConfig(), text: failureMessage({ error, streak, runUrl }), parseMode: 'HTML' });
  console.log('Failure notice sent.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
