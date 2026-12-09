// @ts-check
// Builds today's briefing and sends it to Telegram.
// Logs only counts and names: workflow logs are public in a public repo.
//
// Usage: node scripts/briefing.js [--dry-run] [--profile path] [--sources path]
//   --dry-run  writes the messages to out/briefing.html instead of sending (local use only)
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadProfile, loadSources, checkTopics } from '../src/config.js';
import { runBriefing } from '../src/briefing.js';
import { readTelegramConfig, sendMessage } from '../src/telegram.js';

const { values } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    profile: { type: 'string', default: 'config/profile.example.yaml' },
    sources: { type: 'string', default: 'config/sources.example.yaml' },
  },
});

try {
  const profile = await loadProfile(values.profile);
  const sources = await loadSources(values.sources);
  checkTopics(profile, sources);

  const telegram = values['dry-run'] ? null : readTelegramConfig(); // fail fast, before spending AI quota
  const { messages, stats } = await runBriefing({ profile, sources });

  const summary = [
    '## Noticiero',
    '',
    `- Fuentes: ${stats.sources} (${stats.failedSources.length} con fallo)`,
    `- Noticias recogidas: ${stats.collected}`,
    `- Candidatas para la IA: ${stats.candidates} · partidos: ${stats.matches}`,
    `- Modelo: ${stats.model ?? 'ninguno (sin IA)'} · historias repetidas fusionadas: ${stats.merged}`,
    `- Seleccionadas: ${stats.selected} · mensajes: ${stats.messages}`,
    ...stats.llmErrors.map((e) => `- ⚠️ IA: ${e}`),
    ...stats.failedSources.map((f) => `- ❌ ${f}`),
    '',
  ].join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);

  if (telegram) {
    for (const text of messages) {
      await sendMessage({ ...telegram, text, parseMode: 'HTML' });
    }
    console.log(`Sent ${messages.length} message(s).`);
  } else {
    await mkdir('out', { recursive: true });
    await writeFile('out/briefing.html', messages.join('\n\n<hr>\n\n'));
    console.log('Dry run: messages written to out/briefing.html');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
