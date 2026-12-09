// @ts-check
// Checks every enabled source and prints a report. Never prints item titles:
// workflow logs are public in a public repo.
//
// Usage: node scripts/check-sources.js [path/to/sources.yaml]
import { appendFile } from 'node:fs/promises';
import { loadSources } from '../src/config.js';
import { fetchSource, NotImplementedError } from '../src/sources/index.js';

const CONCURRENCY = 6;
const path = process.argv[2] ?? 'config/sources.example.yaml';

/**
 * @typedef {object} Result
 * @property {import('../src/config.js').Source} source
 * @property {'ok' | 'empty' | 'fail' | 'skipped'} status
 * @property {number} items
 * @property {number | null} newestAgeHours
 * @property {number} ms
 * @property {string} [error]
 */

/**
 * @param {import('../src/config.js').Source} source
 * @returns {Promise<Result>}
 */
async function check(source) {
  const start = performance.now();
  try {
    const items = await fetchSource(source, { env: process.env });
    const newest = items
      .map((i) => i.publishedAt?.getTime() ?? 0)
      .reduce((a, b) => Math.max(a, b), 0);
    return {
      source,
      status: items.length > 0 ? 'ok' : 'empty',
      items: items.length,
      newestAgeHours: newest ? (Date.now() - newest) / 3_600_000 : null,
      ms: performance.now() - start,
    };
  } catch (error) {
    const message = error instanceof Error ? (error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message) : String(error);
    return {
      source,
      status: error instanceof NotImplementedError ? 'skipped' : 'fail',
      items: 0,
      newestAgeHours: null,
      ms: performance.now() - start,
      error: message,
    };
  }
}

/**
 * Runs `task` over `list` with at most `limit` in flight. Never rejects.
 * @template T, R
 * @param {T[]} list
 * @param {number} limit
 * @param {(item: T) => Promise<R>} task
 */
async function pool(list, limit, task) {
  /** @type {R[]} */
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const index = next++;
      results[index] = await task(list[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** @param {number | null} hours */
function age(hours) {
  if (hours == null) return '-';
  if (hours < 0) return 'futuro'; // e.g. the next match
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} d`;
}

const ICON = { ok: '✅', empty: '⚠️', fail: '❌', skipped: '⏭️' };

const sources = (await loadSources(path)).filter((s) => s.enabled);
const results = await pool(sources, CONCURRENCY, check);

const rows = results.map((r) =>
  [
    `${ICON[r.status]} ${r.status}`,
    r.source.id,
    r.source.type,
    r.source.topic,
    String(r.items),
    age(r.newestAgeHours),
    `${Math.round(r.ms)} ms`,
    (r.error ?? '').replaceAll('|', '/'),
  ].join(' | '),
);

const counts = Object.fromEntries(
  ['ok', 'empty', 'fail', 'skipped'].map((s) => [s, results.filter((r) => r.status === s).length]),
);
const header = '| Estado | Fuente | Tipo | Tema | Noticias | Última | Tiempo | Error |\n|---|---|---|---|---|---|---|---|';
const markdown = [
  `## Comprobación de fuentes (${path})`,
  '',
  `✅ ${counts.ok} ok · ⚠️ ${counts.empty} vacías · ❌ ${counts.fail} fallan · ⏭️ ${counts.skipped} sin implementar`,
  '',
  header,
  ...rows.map((r) => `| ${r} |`),
  '',
].join('\n');

console.log(markdown);
for (const r of results) {
  if (r.status === 'fail') console.log(`::warning title=Fuente caída: ${r.source.id}::${r.error}`);
}
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
}

// Red only when nothing works at all (network or config problem), not for a single dead feed.
if (counts.ok === 0) process.exitCode = 1;
