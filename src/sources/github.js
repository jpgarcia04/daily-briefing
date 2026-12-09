// @ts-check
import { fetchJson } from '../http.js';

/** @typedef {import('../config.js').GithubReleasesSource} GithubReleasesSource */
/** @typedef {import('../config.js').GithubCommitsSource} GithubCommitsSource */
/** @typedef {import('./index.js').Item} Item */
/** @typedef {import('./index.js').FetchContext} FetchContext */

const API = 'https://api.github.com';

/**
 * GitHub REST headers. Uses GITHUB_TOKEN when present: anonymous calls share
 * a 60/hour limit per IP, which is easy to hit on shared Actions runners.
 * @param {NodeJS.ProcessEnv} [env]
 */
function githubHeaders(env = process.env) {
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  return headers;
}

/**
 * @param {GithubReleasesSource} source
 * @param {FetchContext} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchGithubReleases(source, ctx = {}) {
  const releases = await fetchJson(`${API}/repos/${source.repo}/releases?per_page=10`, {
    fetchImpl: ctx.fetchImpl,
    headers: githubHeaders(ctx.env),
  });
  const repoName = source.repo.split('/')[1];

  return releases
    .filter((/** @type {any} */ r) => !r.draft && (source.include_prereleases || !r.prerelease))
    .map((/** @type {any} */ r) => {
      const name = r.name && r.name !== r.tag_name ? `: ${r.name}` : '';
      return {
        sourceId: source.id,
        topic: source.topic,
        official: source.official,
        title: `${repoName} ${r.tag_name}${name}`,
        url: r.html_url,
        publishedAt: r.published_at ? new Date(r.published_at) : null,
        summary: (r.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
        content: (r.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000) || undefined,
        publisher: source.repo,
        extra: { prerelease: Boolean(r.prerelease) },
      };
    });
}

/**
 * Commits touching `path` (or the whole repo) in the last `since_days`.
 * @param {GithubCommitsSource} source
 * @param {FetchContext & { now?: number }} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchGithubCommits(source, ctx = {}) {
  const since = new Date((ctx.now ?? Date.now()) - source.since_days * 86_400_000).toISOString();
  const params = new URLSearchParams({ since, per_page: '20' });
  if (source.path) params.set('path', source.path);
  const commits = await fetchJson(`${API}/repos/${source.repo}/commits?${params}`, {
    fetchImpl: ctx.fetchImpl,
    headers: githubHeaders(ctx.env),
    timeoutMs: 30_000,
  });

  return commits.map((/** @type {any} */ c) => {
    const [firstLine, ...rest] = String(c.commit?.message ?? '').split('\n');
    return {
      sourceId: source.id,
      topic: source.topic,
      official: source.official,
      title: firstLine.trim(),
      url: c.html_url,
      publishedAt: c.commit?.committer?.date ? new Date(c.commit.committer.date) : null,
      summary: rest.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500),
      publisher: source.repo,
    };
  });
}
