// @ts-check
import { fetchJson } from '../http.js';

/** @typedef {import('../config.js').FootballSource} FootballSource */
/** @typedef {import('./index.js').Item} Item */
/** @typedef {import('./index.js').FetchContext} FetchContext */

const API = 'https://api.football-data.org/v4';
const UPCOMING = new Set(['SCHEDULED', 'TIMED', 'POSTPONED']);
const LIVE = new Set(['IN_PLAY', 'PAUSED', 'EXTRA_TIME', 'PENALTY_SHOOTOUT']);
const COMPETITION_NAMES = { PD: 'LaLiga', CL: 'Champions League', CDR: 'Copa del Rey' };
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
const ESPN_LEAGUE_NAMES = { 'esp.copa_del_rey': 'Copa del Rey', 'esp.super_cup': 'Supercopa' };

/** @param {string} s */
const normalise = (s) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\b(fc|cf|club de futbol|club)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** @param {NodeJS.ProcessEnv} [env] */
function token(env = process.env) {
  const value = env.FOOTBALL_DATA_TOKEN?.trim();
  if (!value) throw new Error('Missing FOOTBALL_DATA_TOKEN secret');
  return value;
}

/**
 * Cache of competition team lists for one run, so two teams in the same
 * league cost one request (the free plan allows 10 requests per minute).
 * @type {Map<string, Promise<any[]>>}
 */
const teamsCache = new Map();

/**
 * Finds a team id by name inside a competition.
 * @param {string} name
 * @param {string} competition
 * @param {{ fetchImpl?: typeof fetch, headers: Record<string, string> }} http
 */
export async function resolveTeamId(name, competition, http) {
  const cacheKey = competition;
  if (!teamsCache.has(cacheKey)) {
    const request = fetchJson(`${API}/competitions/${competition}/teams`, http).then((d) => d.teams ?? []);
    request.catch(() => teamsCache.delete(cacheKey));
    teamsCache.set(cacheKey, request);
  }
  const teams = await /** @type {Promise<any[]>} */ (teamsCache.get(cacheKey));
  const wanted = normalise(name);
  const team = teams.find((t) =>
    [t.name, t.shortName, t.tla].filter(Boolean).some((n) => normalise(n) === wanted),
  );
  if (!team) {
    throw new Error(`Team "${name}" not found in ${competition}. Set team_id in the config.`);
  }
  return /** @type {number} */ (team.id);
}

/** Only for tests. */
export function clearTeamsCache() {
  teamsCache.clear();
}

/** @param {Date} date */
function madridDate(date) {
  return new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

/** @param {any} match */
function competitionName(match) {
  const code = match.competition?.code;
  return COMPETITION_NAMES[/** @type {keyof typeof COMPETITION_NAMES} */ (code)] ?? match.competition?.name ?? '';
}

/** @param {any} team */
const teamName = (team) => team?.shortName || team?.name || '?';

/**
 * Builds the item for one match.
 * @param {FootballSource} source
 * @param {any} match
 * @param {'next' | 'last' | 'live'} kind
 * @returns {Item}
 */
function matchItem(source, match, kind) {
  const date = new Date(match.utcDate);
  const home = teamName(match.homeTeam);
  const away = teamName(match.awayTeam);
  const competition = competitionName(match);
  const score = match.score?.fullTime ?? {};

  let title;
  if (kind === 'last') {
    title = `Resultado: ${home} ${score.home ?? '?'}-${score.away ?? '?'} ${away}`;
  } else if (kind === 'live') {
    title = `En juego: ${home} ${score.home ?? 0}-${score.away ?? 0} ${away}`;
  } else {
    const when = match.status === 'POSTPONED' ? 'aplazado' : madridDate(date);
    title = `Próximo partido: ${home} - ${away} (${when})`;
  }

  return {
    sourceId: source.id,
    topic: source.topic,
    official: true,
    title: competition ? `${title} · ${competition}` : title,
    url: '',
    key: `football-data:${match.id}:${kind}`,
    publishedAt: date,
    summary: '',
    publisher: 'football-data.org',
    extra: { kind, matchId: match.id, status: match.status, competition, home, away, score },
  };
}

/** @param {any} score ESPN gives a number, a string or { value, displayValue }. */
function espnScore(score) {
  const raw = typeof score === 'object' && score !== null ? (score.value ?? score.displayValue) : score;
  const n = Number(raw);
  return raw === undefined || raw === null || raw === '' || Number.isNaN(n) ? null : n;
}

/**
 * One ESPN schedule event in football-data's match shape, so both lists merge.
 * @param {any} event
 * @param {string} league
 */
export function espnMatch(event, league) {
  const comp = event.competitions?.[0] ?? {};
  const status = comp.status?.type ?? event.status?.type ?? {};
  const side = (/** @type {string} */ where) => comp.competitors?.find((/** @type {any} */ c) => c.homeAway === where) ?? {};
  const home = side('home');
  const away = side('away');
  const state =
    status.name === 'STATUS_POSTPONED'
      ? 'POSTPONED'
      : status.state === 'in'
        ? 'IN_PLAY'
        : status.state === 'post' && status.completed !== false
          ? 'FINISHED'
          : 'TIMED';
  return {
    id: `espn-${event.id}`,
    utcDate: event.date,
    status: state,
    competition: { name: ESPN_LEAGUE_NAMES[/** @type {keyof typeof ESPN_LEAGUE_NAMES} */ (league)] ?? event.league?.abbreviation ?? league },
    homeTeam: { shortName: home.team?.shortDisplayName || home.team?.displayName },
    awayTeam: { shortName: away.team?.shortDisplayName || away.team?.displayName },
    score: { fullTime: { home: espnScore(home.score), away: espnScore(away.score) } },
  };
}

/**
 * Cup matches from ESPN: upcoming (fixture=true) and played. A failing league is skipped:
 * the league matches from football-data still go out.
 * @param {NonNullable<FootballSource['espn']>} espn
 * @param {typeof fetch | undefined} fetchImpl
 */
async function fetchEspnMatches(espn, fetchImpl) {
  const lists = await Promise.all(
    espn.leagues.flatMap((league) =>
      ['?fixture=true', ''].map((query) =>
        fetchJson(`${ESPN}/${league}/teams/${espn.team_id}/schedule${query}`, { fetchImpl })
          .then((d) => (d.events ?? []).map((/** @type {any} */ e) => espnMatch(e, league)))
          .catch((error) => {
            console.warn(`ESPN ${league}: ${error instanceof Error ? error.message : error}`);
            return [];
          }),
      ),
    ),
  );
  const byId = new Map(lists.flat().filter((m) => m.utcDate).map((m) => [m.id, m]));
  return [...byId.values()];
}

/**
 * Next and/or last match of a team. Fetches the whole season (about 50 matches
 * at most) in one call and picks client-side, so it works across breaks of any length.
 *
 * @param {FootballSource} source
 * @param {FetchContext & { now?: number }} [ctx]
 * @returns {Promise<Item[]>}
 */
export async function fetchFootball(source, ctx = {}) {
  const http = { fetchImpl: ctx.fetchImpl, headers: { 'X-Auth-Token': token(ctx.env) } };
  const teamId = source.team_id ?? (await resolveTeamId(source.team, source.competition, http));
  const data = await fetchJson(`${API}/teams/${teamId}/matches`, http);
  const now = ctx.now ?? Date.now();

  const own = data.matches ?? [];
  // A cup match ESPN also lists under a league football-data covers would show twice.
  const sameKickoff = (/** @type {any} */ m) =>
    own.some((/** @type {any} */ o) => Math.abs(new Date(o.utcDate).getTime() - new Date(m.utcDate).getTime()) < 3 * 3_600_000);
  const cups = source.espn ? (await fetchEspnMatches(source.espn, ctx.fetchImpl)).filter((m) => !sameKickoff(m)) : [];

  const matches = [...own, ...cups].sort(
    (a, b) => new Date(a.utcDate).getTime() - new Date(b.utcDate).getTime(),
  );

  /** @type {Item[]} */
  const items = [];
  const live = matches.find((m) => LIVE.has(m.status));
  if (live) items.push(matchItem(source, live, 'live'));

  if (source.include.includes('last')) {
    const last = matches.filter((m) => m.status === 'FINISHED').at(-1);
    if (last) items.push(matchItem(source, last, 'last'));
  }
  if (source.include.includes('next')) {
    const next = matches.find((m) => UPCOMING.has(m.status) && new Date(m.utcDate).getTime() >= now - 3 * 3_600_000);
    if (next) items.push(matchItem(source, next, 'next'));
  }
  return items;
}
