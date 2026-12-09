// @ts-check
import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'use lowercase letters, digits and dashes');

const base = {
  id,
  topic: z.string().min(1),
  enabled: z.boolean().default(true),
  official: z.boolean().default(false),
};

const RssSource = z.object({ ...base, type: z.literal('rss'), url: z.url() }).strict();

const GoogleNewsSource = z
  .object({
    ...base,
    type: z.literal('google_news'),
    query: z.string().min(1),
    lang: z.string().default('es'),
    country: z.string().default('ES'),
    when: z.string().regex(/^\d+[hd]$/).optional(),
  })
  .strict();

const FootballSource = z
  .object({
    ...base,
    type: z.literal('football'),
    provider: z.literal('football-data'),
    team: z.string().min(1),
    team_id: z.number().int().positive().optional(), // skips the name lookup
    competition: z.string().default('PD'), // where to look the team up by name
    include: z.array(z.enum(['next', 'last'])).default(['next', 'last']),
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
