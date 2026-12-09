// @ts-check
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * What Alfred already delivered. Lives in the private data repo.
 * @typedef {object} State
 * @property {1} version
 * @property {string | null} lastBriefing Local date (YYYY-MM-DD) of the last daily briefing.
 * @property {Record<string, string>} sent Item key -> ISO time it was sent.
 */

/** Longer than any source window (max 30 days), so pruned items never come back. */
export const RETENTION_DAYS = 45;

/** @returns {State} */
export const emptyState = () => ({ version: 1, lastBriefing: null, sent: {} });

/**
 * Reads the state file. A missing file means a fresh start; a corrupt one is an
 * error (better to stop than to resend everything).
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
  if (data?.version !== 1 || typeof data.sent !== 'object' || data.sent === null) {
    throw new Error(`Unrecognised state file: ${path}`);
  }
  return { version: 1, lastBriefing: data.lastBriefing ?? null, sent: data.sent };
}

/**
 * @param {State} state
 * @param {Date} now
 * @param {number} [days]
 * @returns {State}
 */
export function prune(state, now, days = RETENTION_DAYS) {
  const cutoff = now.getTime() - days * 86_400_000;
  const sent = Object.fromEntries(
    Object.entries(state.sent).filter(([, iso]) => new Date(iso).getTime() >= cutoff),
  );
  return { ...state, sent };
}

/**
 * @param {State} state
 * @param {string[]} keys
 * @param {Date} now
 * @returns {State}
 */
export function recordSent(state, keys, now) {
  const sent = { ...state.sent };
  for (const key of keys) if (key) sent[key] = now.toISOString();
  return { ...state, sent };
}

/**
 * Writes the state with sorted keys, so git diffs stay small and readable.
 * @param {string} path
 * @param {State} state
 */
export async function saveState(path, state) {
  const sent = Object.fromEntries(Object.entries(state.sent).sort(([a], [b]) => a.localeCompare(b)));
  await mkdir(dirname(path), { recursive: true }); // a new data repo has no state/ yet
  await writeFile(path, `${JSON.stringify({ version: 1, lastBriefing: state.lastBriefing, sent }, null, 2)}\n`);
}
