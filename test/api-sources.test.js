import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fetchHackerNews } from '../src/sources/hackernews.js';
import { fetchGithubReleases, fetchGithubCommits } from '../src/sources/github.js';
import { fetchFootball, clearTeamsCache } from '../src/sources/football.js';

/**
 * Fake fetch: routes by URL substring to a JSON body, or to error(status, body).
 * @param {Record<string, any>} routes
 */
function router(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    const key = Object.keys(routes).find((k) => String(url).includes(k));
    if (!key) return new Response('not found', { status: 404 });
    const route = routes[key];
    const [status, body] = route instanceof ErrorRoute ? [route.status, route.body] : [200, route];
    return new Response(JSON.stringify(body), { status });
  };
  return { impl, calls };
}

class ErrorRoute {
  constructor(status, body) {
    this.status = status;
    this.body = body;
  }
}
const error = (status, body) => new ErrorRoute(status, body);

const NOW = Date.parse('2026-12-09T12:00:00Z');

test('hackernews filters by points and window and keeps the signals', async () => {
  const { impl, calls } = router({
    'hn.algolia.com': {
      hits: [
        { objectID: '1', title: 'Big launch', url: 'https://x.test/1', points: 512, num_comments: 200, created_at: '2026-12-09T08:00:00Z' },
        { objectID: '2', title: 'Ask HN: something', url: null, points: 350, num_comments: 90, created_at: '2026-12-09T09:00:00Z' },
      ],
    },
  });
  const source = { id: 'hn', type: 'hackernews', topic: 'dev', official: false, min_points: 300, window_hours: 24 };
  const items = await fetchHackerNews(source, { fetchImpl: impl, now: NOW });

  const query = new URL(calls[0].url).searchParams;
  assert.equal(query.get('numericFilters'), `points>=300,created_at_i>${NOW / 1000 - 86400}`);
  assert.equal(items[0].extra.points, 512);
  assert.equal(items[1].url, 'https://news.ycombinator.com/item?id=2'); // no external link
});

test('github releases skip drafts and prereleases, and send the token', async () => {
  const { impl, calls } = router({
    '/releases': [
      { tag_name: 'v2.0.0', name: 'Big one', html_url: 'https://g.test/2', published_at: '2026-12-01T00:00:00Z', body: 'Notes', draft: false, prerelease: false },
      { tag_name: 'v2.1.0-rc1', name: 'v2.1.0-rc1', html_url: 'https://g.test/rc', published_at: '2026-12-05T00:00:00Z', draft: false, prerelease: true },
      { tag_name: 'v3', html_url: 'https://g.test/d', draft: true, prerelease: false },
    ],
  });
  const source = { id: 'r', type: 'github_releases', topic: 'laptop', official: false, repo: 'owner/tool', include_prereleases: false };
  const items = await fetchGithubReleases(source, { fetchImpl: impl, env: { GITHUB_TOKEN: 'secret' } });

  assert.deepEqual(items.map((i) => i.title), ['tool v2.0.0: Big one']);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret');
});

test('github commits use path and since, and split the message', async () => {
  const { impl, calls } = router({
    '/commits': [
      { html_url: 'https://g.test/c1', commit: { message: 'platform/x86: acer-wmi: Add ANV15-51\n\nLonger\nbody', committer: { date: '2026-12-02T10:00:00Z' } } },
    ],
  });
  const source = { id: 'c', type: 'github_commits', topic: 'laptop', official: false, repo: 'torvalds/linux', path: 'drivers/platform/x86/acer-wmi.c', since_days: 30 };
  const [item] = await fetchGithubCommits(source, { fetchImpl: impl, env: {}, now: NOW });

  const query = new URL(calls[0].url).searchParams;
  assert.equal(query.get('path'), 'drivers/platform/x86/acer-wmi.c');
  assert.equal(query.get('since'), '2026-11-09T12:00:00.000Z');
  assert.equal(item.title, 'platform/x86: acer-wmi: Add ANV15-51');
  assert.equal(item.summary, 'Longer body');
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

// ---------- football ----------

const TEAMS = {
  teams: [
    { id: 81, name: 'FC Barcelona', shortName: 'Barça', tla: 'FCB' },
    { id: 92, name: 'Málaga CF', shortName: 'Málaga', tla: 'MAL' },
  ],
};

const MATCHES = {
  matches: [
    // deliberately unsorted
    { id: 3, utcDate: '2026-12-13T20:00:00Z', status: 'TIMED', competition: { code: 'PD', name: 'Primera Division' }, homeTeam: { shortName: 'Barça' }, awayTeam: { shortName: 'Real Madrid' }, score: { fullTime: { home: null, away: null } } },
    { id: 1, utcDate: '2026-11-29T15:00:00Z', status: 'FINISHED', competition: { code: 'PD' }, homeTeam: { shortName: 'Sevilla' }, awayTeam: { shortName: 'Barça' }, score: { fullTime: { home: 0, away: 3 } } },
    { id: 2, utcDate: '2026-12-08T20:00:00Z', status: 'FINISHED', competition: { code: 'CL', name: 'UEFA Champions League' }, homeTeam: { shortName: 'Barça' }, awayTeam: { shortName: 'Man City' }, score: { fullTime: { home: 2, away: 1 } } },
    { id: 4, utcDate: '2027-01-03T17:00:00Z', status: 'SCHEDULED', competition: { code: 'PD' }, homeTeam: { shortName: 'Getafe' }, awayTeam: { shortName: 'Barça' }, score: { fullTime: {} } },
  ],
};

const footballSource = (extra = {}) => ({
  id: 'barca', type: 'football', topic: 'football', official: false,
  provider: 'football-data', team: 'FC Barcelona', competition: 'PD', include: ['next', 'last'], ...extra,
});

beforeEach(() => clearTeamsCache());

test('football resolves the team by name and picks last result and next match', async () => {
  const { impl, calls } = router({ '/competitions/PD/teams': TEAMS, '/teams/81/matches': MATCHES });
  const items = await fetchFootball(footballSource(), { fetchImpl: impl, env: { FOOTBALL_DATA_TOKEN: 'k' }, now: NOW });

  assert.equal(calls[0].init.headers['X-Auth-Token'], 'k');
  assert.deepEqual(items.map((i) => i.extra.kind), ['last', 'next']);
  assert.equal(items[0].title, 'Resultado: Barça 2-1 Man City · Champions League');
  assert.match(items[1].title, /^Próximo partido: Barça - Real Madrid \(.+\) · LaLiga$/);
  assert.match(items[1].title, /21:00/); // 20:00 UTC shown in Madrid time
  assert.equal(items[1].key, 'football-data:3:next');
});

test('football matches names without accents or club suffixes', async () => {
  const { impl } = router({ '/competitions/PD/teams': TEAMS, '/teams/92/matches': { matches: [] } });
  const items = await fetchFootball(footballSource({ team: 'malaga' }), { fetchImpl: impl, env: { FOOTBALL_DATA_TOKEN: 'k' }, now: NOW });
  assert.deepEqual(items, []);
});

test('football looks the league up once for several teams', async () => {
  const { impl, calls } = router({ '/competitions/PD/teams': TEAMS, '/matches': { matches: [] } });
  const ctx = { fetchImpl: impl, env: { FOOTBALL_DATA_TOKEN: 'k' }, now: NOW };
  await Promise.all([fetchFootball(footballSource(), ctx), fetchFootball(footballSource({ team: 'Málaga CF' }), ctx)]);
  assert.equal(calls.filter((c) => c.url.includes('/competitions/')).length, 1);
});

test('football uses team_id directly when given', async () => {
  const { impl, calls } = router({ '/teams/81/matches': MATCHES });
  await fetchFootball(footballSource({ team_id: 81 }), { fetchImpl: impl, env: { FOOTBALL_DATA_TOKEN: 'k' }, now: NOW });
  assert.equal(calls.length, 1);
});

test('football explains a missing token and an unknown team', async () => {
  await assert.rejects(fetchFootball(footballSource(), { env: {} }), /Missing FOOTBALL_DATA_TOKEN/);
  const { impl } = router({ '/competitions/PD/teams': TEAMS });
  await assert.rejects(
    fetchFootball(footballSource({ team: 'Atlético' }), { fetchImpl: impl, env: { FOOTBALL_DATA_TOKEN: 'k' } }),
    /not found in PD/,
  );
});

test('API error messages are surfaced', async () => {
  const { impl } = router({ '/competitions/PD/teams': error(403, { message: 'The resource you are looking for is restricted.' }) });
  await assert.rejects(
    fetchFootball(footballSource(), { fetchImpl: impl, env: { FOOTBALL_DATA_TOKEN: 'k' } }),
    /HTTP 403.*restricted/,
  );
});
