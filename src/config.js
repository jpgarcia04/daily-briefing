// @ts-check
import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'use lowercase letters, digits and dashes');

const base = {
  id,
  name: z.string().min(1).optional(), // shown as the outlet when the feed gives none
  topic: z.string().min(1),
  enabled: z.boolean().default(true),
  official: z.boolean().default(false),
};

const RssSource = z.object({ ...base, type: z.literal('rss'), url: z.url() }).strict();

const GoogleNewsSource = z
  .object({
    ...base,
    type: z.literal('google_news'),
    query: z.string().min(1).optional(),
    // Instead of a search: the front page or one Google News section.
    section: z
      .enum(['top', 'WORLD', 'NATION', 'BUSINESS', 'TECHNOLOGY', 'ENTERTAINMENT', 'SPORTS', 'SCIENCE', 'HEALTH'])
      .optional(),
    lang: z.string().default('es'),
    country: z.string().default('ES'),
    when: z.string().regex(/^\d+[hd]$/).optional(),
  })
  .strict()
  .refine((s) => Boolean(s.query) !== Boolean(s.section), {
    message: 'google_news needs either query or section (not both)',
  });

const FootballSource = z
  .object({
    ...base,
    type: z.literal('football'),
    provider: z.literal('football-data'),
    team: z.string().min(1),
    team_id: z.number().int().positive().optional(), // skips the name lookup
    competition: z.string().default('PD'), // where to look the team up by name
    include: z.array(z.enum(['next', 'last'])).default(['next', 'last']),
    // Cups the free football-data plan does not cover (Copa del Rey, Supercopa), from ESPN's
    // public schedule. team_id is the number in espn.com/soccer/team/_/id/83.
    espn: z
      .object({
        team_id: z.number().int().positive(),
        leagues: z.array(z.string().regex(/^[a-z0-9_.]+$/)).min(1), // e.g. esp.copa_del_rey, esp.super_cup
      })
      .strict()
      .optional(),
  })
  .strict();

const HackerNewsSource = z
  .object({
    ...base,
    type: z.literal('hackernews'),
    min_points: z.number().int().positive(),
    window_hours: z.number().int().positive().default(24),
  })
  .strict();

const GithubReleasesSource = z
  .object({
    ...base,
    type: z.literal('github_releases'),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    include_prereleases: z.boolean().default(false),
  })
  .strict();

const GithubCommitsSource = z
  .object({
    ...base,
    type: z.literal('github_commits'),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    path: z.string().min(1).optional(),
    since_days: z.number().int().positive().default(7),
  })
  .strict();

export const Source = z.discriminatedUnion('type', [
  RssSource,
  GoogleNewsSource,
  FootballSource,
  HackerNewsSource,
  GithubReleasesSource,
  GithubCommitsSource,
]);

const SourcesFile = z
  .object({ sources: z.array(Source).min(1) })
  .strict()
  .superRefine(({ sources }, ctx) => {
    const seen = new Set();
    sources.forEach((s, i) => {
      if (seen.has(s.id)) {
        ctx.addIssue({ code: 'custom', message: `duplicate id "${s.id}"`, path: ['sources', i, 'id'] });
      }
      seen.add(s.id);
    });
  });

/** @typedef {z.infer<typeof Source>} Source */
/** @typedef {z.infer<typeof RssSource>} RssSource */
/** @typedef {z.infer<typeof GoogleNewsSource>} GoogleNewsSource */
/** @typedef {z.infer<typeof FootballSource>} FootballSource */
/** @typedef {z.infer<typeof HackerNewsSource>} HackerNewsSource */
/** @typedef {z.infer<typeof GithubReleasesSource>} GithubReleasesSource */
/** @typedef {z.infer<typeof GithubCommitsSource>} GithubCommitsSource */

/**
 * Parses and validates the sources YAML text.
 * @param {string} yamlText
 * @returns {Source[]}
 */
export function parseSources(yamlText) {
  const result = SourcesFile.safeParse(parseYaml(yamlText));
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid sources config:\n${details}`);
  }
  return result.data.sources;
}

/**
 * @param {string} path
 * @returns {Promise<Source[]>}
 */
export async function loadSources(path) {
  return parseSources(await readFile(path, 'utf8'));
}

// ---------------------------------------------------------------- profile

const Topic = z
  .object({
    label: z.string().min(1),
    emoji: z.string().default('•'),
    max_items: z.number().int().positive(),
    max_per_source: z.number().int().positive().optional(), // so one busy source does not fill the section
    threshold: z.number().min(1).max(10),
    interest: z.string().min(1),
    max_age_hours: z.number().positive().default(26),
    prefilter_cap: z.number().int().positive().default(40),
    always_tags: z.array(z.string()).default([]),
    always_max: z.number().int().nonnegative().default(2),
    // Words or phrases that rule an item out before the AI sees it (title or outlet).
    // Whole words, accents and case ignored; * stands for any letters (e.g. "*basket").
    exclude: z.array(z.string().min(1)).default([]),
    detail: z.enum(['none', 'reason', 'summary']).default('reason'), // line under each headline
    summary_words: z.number().int().min(10).max(120).default(40), // longest summary, in words
    read_article: z.boolean().default(false), // open the article page when the feed has no text
    alert_min_score: z.number().min(1).max(10).optional(), // stricter (or looser) than alerts.min_score
  })
  .strict();

const Provider = z
  .object({
    api: z.enum(['gemini', 'groq']),
    model: z.string().min(1),
    max_items_per_call: z.number().int().positive().default(250),
    max_chars_per_call: z.number().int().positive().default(60_000), // prompt text per call (scoring and summaries)
    gap_seconds: z.number().nonnegative().default(0),
    timeout_seconds: z.number().positive().default(120),
    max_tokens: z.number().int().positive().default(16384),
    reasoning_effort: z.enum(['none', 'minimal', 'low', 'medium', 'high']).optional(),
    temperature: z.number().min(0).max(2).optional(), // 0.2 unless set (the daily ideas use more)
  })
  .strict();

const HHMM = z.string().regex(/^\d{2}:\d{2}$/);

// Hourly check: what is worth seeing now goes out at once, the rest waits for the briefing.
const Alerts = z
  .object({
    enabled: z.boolean().default(true),
    min_score: z.number().min(1).max(10).default(8.5), // final score to send it now
    max_age_hours: z.number().positive().default(3), // older news waits for the briefing
    quiet_hours: z.tuple([HHMM, HHMM]).default(['23:00', '09:00']), // local [from, to): nothing is sent
    max_per_day: z.number().int().positive().default(10), // safety limit against bugs, not a quota
    max_items_per_topic: z.number().int().positive().default(2), // per message, so no section floods it
    loud_tags: z.array(z.string()).default(['driver', 'bios', 'problema', 'fichaje', 'lesion', 'lanzamiento']),
    loud_min_score: z.number().min(1).max(10).default(9), // with a loud tag: notification with sound
  })
  .strict();

// "Aprende algo hoy": a short piece about a random subject at the end of the briefing.
const Learn = z
  .object({
    enabled: z.boolean().default(true),
    lang: z.string().regex(/^[a-z]{2,3}$/).default('es'), // Wikipedia edition the subjects come from
    // Where the subjects come from. ideas: each day the model proposes article titles in one of
    // `fields` (in turn), and Wikipedia gives their text. categories: articles of `categories`.
    // Either way, if nothing comes out: `categories`, and then random articles.
    source: z.enum(['ideas', 'categories']).default('ideas'),
    fields: z
      .array(z.string().min(1))
      .min(1)
      .default(['física', 'química', 'biología', 'cuerpo humano', 'psicología y cerebro', 'matemáticas', 'astronomía', 'la Tierra y el clima', 'tecnología e ingeniería', 'informática', 'materiales y objetos cotidianos', 'comida y cocina', 'economía', 'lenguaje', 'animales y plantas']),
    // Featured and good articles of the Spanish edition by default; the "Category:" prefix is optional.
    categories: z.array(z.string().min(1)).default(['Wikipedia:Artículos destacados', 'Wikipedia:Artículos buenos']),
    words: z.number().int().min(30).max(200).default(90), // length of the explanation
    avoid: z.array(z.string().min(1)).default([]), // subjects never to pick, in plain words
    // What kind of subject to pick, told to the model in plain words.
    focus: z
      .string()
      .min(1)
      .default(
        'Aprender algo nuevo: conceptos, fenómenos y cómo funcionan las cosas; lo que poca gente sabe y cambia cómo ves algo cotidiano. Ejemplo perfecto: que el frío no existe, es solo falta de calor, y que por eso hay un límite (el cero absoluto, −273,15 °C) en el que las partículas casi dejan de moverse. Nada de historia: ni biografías, ni gobernantes, ni guerras, ni acontecimientos del pasado; tampoco obras concretas (libros, cómics, películas) ni lugares concretos.',
      ),
    // Articles left out before the model sees them, by their Wikipedia categories or short description
    // (part of the name is enough; accents and case ignored). The default drops biographies and history.
    skip: z
      .array(z.string().min(1))
      .default(['Nacidos en', 'Fallecidos en', 'Batallas', 'Guerras', 'Conflictos', 'Asedios', 'Dinastías', 'Emperadores', 'Monarcas', 'Reyes de', 'Papas', 'Políticos', 'Militares', 'Historia de', 'Tratados', 'Elecciones', 'Imperio']),
  })
  .strict();

const ProfileFile = z
  .object({
    name: z.string().default(''),
    about: z.string().max(500).default(''), // who the reader is, so the chat explains at their level
    timezone: z.string().default('Europe/Madrid'),
    briefing_time: HHMM.default('13:00'),
    alerts: Alerts.default(() => Alerts.parse({})),
    learn: Learn.optional(), // off unless present
    topics: z.record(z.string(), Topic).refine((t) => Object.keys(t).length > 0, 'at least one topic'),
    llm: z
      .object({
        briefing: z.array(z.string()).min(1),
        write: z.array(z.string()).min(1).optional(), // summaries of the chosen items; defaults to `briefing`
        chat: z.array(z.string()).min(1).optional(), // answers in the Telegram chat; defaults to `write`
        providers: z.record(z.string(), Provider),
      })
      .strict()
      .superRefine((llm, ctx) => {
        for (const chain of /** @type {const} */ (['briefing', 'write', 'chat'])) {
          (llm[chain] ?? []).forEach((name, i) => {
            if (!llm.providers[name]) {
              ctx.addIssue({ code: 'custom', message: `unknown provider "${name}"`, path: [chain, i] });
            }
          });
        }
      }),
  })
  .strict();

/** @typedef {z.infer<typeof ProfileFile>} Profile */
/** @typedef {z.infer<typeof Topic>} TopicConfig */
/** @typedef {z.infer<typeof Provider>} ProviderConfig */
/** @typedef {z.infer<typeof Alerts>} AlertsConfig */
/** @typedef {z.infer<typeof Learn>} LearnConfig */

/**
 * @param {z.ZodError} error
 * @param {string} what
 */
function configError(error, what) {
  const details = error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  return new Error(`Invalid ${what}:\n${details}`);
}

/**
 * @param {string} yamlText
 * @returns {Profile}
 */
export function parseProfile(yamlText) {
  const result = ProfileFile.safeParse(parseYaml(yamlText));
  if (!result.success) throw configError(result.error, 'profile');
  return result.data;
}

/**
 * @param {string} path
 * @returns {Promise<Profile>}
 */
export async function loadProfile(path) {
  return parseProfile(await readFile(path, 'utf8'));
}

/**
 * Every source topic must exist in the profile, or its items would be lost silently.
 * @param {Profile} profile
 * @param {Source[]} sources
 */
export function checkTopics(profile, sources) {
  const unknown = [...new Set(sources.map((s) => s.topic))].filter((t) => !profile.topics[t]);
  if (unknown.length > 0) {
    throw new Error(`Sources use topics missing from the profile: ${unknown.join(', ')}`);
  }
}
