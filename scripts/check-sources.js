// @ts-check
// Checks every enabled source and prints a report. Never prints item titles:
// workflow logs are public in a public repo.
//
// Usage: node scripts/check-sources.js [path/to/sources.yaml]
import { appendFile } from 'node:fs/promises';
import { loadSources } from '../src/config.js';
import { collectAll } from '../src/collect.js';
import { checkLearnSources } from '../src/pipeline/learn.js';
import { parseProfile } from '../src/config.js';

const path = process.argv[2] ?? 'config/sources.example.yaml';

/** @param {number | null} hours */
function age(hours) {
  if (hours == null) return '-';
  if (hours < 0) return 'futuro'; // e.g. the next match
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} d`;
}

const ICON = { ok: '✅', empty: '⚠️', fail: '❌', skipped: '⏭️' };

const results = await collectAll(await loadSources(path), { env: process.env });

const rows = results.map((r) => {
  const newest = r.items.map((i) => i.publishedAt?.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
  return [
    `${ICON[r.status]} ${r.status}`,
    r.source.id,
    r.source.type,
    r.source.topic,
    String(r.items.length),
    age(newest ? (Date.now() - newest) / 3_600_000 : null),
    `${Math.round(r.ms)} ms`,
    (r.error ?? '').replaceAll('|', '/'),
  ].join(' | ');
});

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

// "Aprende algo hoy": the default Wikipedia categories (counts only).
try {
  const { learn } = parseProfile('topics: { x: { label: x, max_items: 1, threshold: 1, interest: x } }\nlearn: {}\nllm: { briefing: [a], providers: { a: { api: gemini, model: m } } }');
  if (learn) {
    const rows = await checkLearnSources(learn);
    const text = ['', '## Aprende algo hoy (Wikipedia)', '', ...rows.map((r) => `- ${r.category}: ${r.members} artículos en la primera página, ${r.usable} de ${Math.min(r.members, 6)} con texto suficiente`), ''].join('\n');
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  }
} catch (error) {
  console.log(`::warning title=Wikipedia::${error instanceof Error ? error.message : String(error)}`);
}

// Red only when nothing works at all (network or config problem), not for a single dead feed.
if (counts.ok === 0) process.exitCode = 1;
