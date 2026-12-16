import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState, saveState, prune, recordSent, emptyState, hashKey, skipSet, RETENTION_DAYS } from '../src/state.js';
import { shouldSendBriefing, localParts } from '../src/schedule.js';
import { prefilter } from '../src/pipeline/filter.js';
import { profile, item } from './helpers/fixtures.js';

const tmp = () => mkdtemp(join(tmpdir(), 'alfred-'));

test('a missing state file is a fresh start; a corrupt one is an error', async () => {
  const dir = await tmp();
  assert.deepEqual(await loadState(join(dir, 'nope.json')), emptyState());
  await writeFile(join(dir, 'bad.json'), '{"hello":1}');
  await assert.rejects(loadState(join(dir, 'bad.json')), /Unrecognised state/);
});

test('state round-trips with sorted keys', async () => {
  const path = join(await tmp(), 'sent.json');
  const now = new Date('2026-12-09T12:07:00Z');
  const state = { ...recordSent(emptyState(), ['b', 'a', ''], now), lastBriefing: '2026-12-09' };
  await saveState(path, state);
  const text = await readFile(path, 'utf8');
  const [first, second] = [hashKey('a'), hashKey('b')].sort();
  assert.ok(text.indexOf(`"${first}"`) < text.indexOf(`"${second}"`));
  assert.doesNotMatch(text, /"a"|"b"/); // keys are hashed
  assert.ok(skipSet(state).has('a'));
  assert.ok(skipSet({ ...emptyState(), sent: { 'https://old.test/plain': now.toISOString() } }).has('https://old.test/plain')); // old files
  assert.deepEqual(await loadState(path), state);
  assert.equal(Object.keys(state.sent).length, 2); // empty key ignored
});

test('prune drops entries older than the retention', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  const old = new Date(now.getTime() - (RETENTION_DAYS + 1) * 86_400_000).toISOString();
  const recent = new Date(now.getTime() - 86_400_000).toISOString();
  const pruned = prune({ ...emptyState(), sent: { old, recent } }, now);
  assert.deepEqual(Object.keys(pruned.sent), ['recent']);
  assert.ok(RETENTION_DAYS > 30); // longer than any source window
});

test('local time follows Madrid in winter and summer', () => {
  assert.deepEqual(localParts(new Date('2026-12-09T12:07:00Z'), 'Europe/Madrid'), { date: '2026-12-09', time: '13:07' });
  assert.deepEqual(localParts(new Date('2026-07-09T11:07:00Z'), 'Europe/Madrid'), { date: '2026-07-09', time: '13:07' });
  assert.deepEqual(localParts(new Date('2026-12-09T23:30:00Z'), 'Europe/Madrid'), { date: '2026-12-10', time: '00:30' });
});

test('of the two daily cron runs, exactly one sends (winter and summer)', () => {
  const run = (iso, lastBriefing = null) =>
    shouldSendBriefing({ now: new Date(iso), timeZone: 'Europe/Madrid', briefingTime: '13:00', lastBriefing });
  // winter: 11:07 UTC = 12:07 local (too early), 12:07 UTC = 13:07 (send)
  assert.equal(run('2026-12-09T11:07:00Z').send, false);
  assert.equal(run('2026-12-09T12:07:00Z').send, true);
  // summer: 11:07 UTC = 13:07 local (send), 12:07 UTC = 14:07 but already sent
  assert.equal(run('2026-07-09T11:07:00Z').send, true);
  const second = run('2026-07-09T12:07:00Z', '2026-07-09');
  assert.equal(second.send, false);
  assert.match(second.reason, /already sent/);
  // a delayed run still sends if nothing went out today
  assert.equal(run('2026-12-09T15:40:00Z', '2026-12-08').send, true);
});

test('sent news are skipped but the next match keeps showing until played', () => {
  const now = new Date('2026-12-09T12:00:00Z').getTime();
  const news = item({ publishedAt: new Date(now - 3_600_000) });
  const next = item({ topic: 'football', url: '', key: 'football-data:7:next', publishedAt: new Date(now + 86_400_000), extra: { kind: 'next' } });
  const last = item({ topic: 'football', url: '', key: 'football-data:6:last', publishedAt: new Date(now - 3_600_000), extra: { kind: 'last' } });
  const { candidates, matches } = prefilter([news, next, last], profile, {
    now,
    alreadySent: new Set([news.url, next.key, last.key]),
  });
  assert.equal(candidates.length, 0);
  assert.deepEqual(matches.map((m) => m.key), ['football-data:7:next']);
});

test('version 1 state files are upgraded; seen, pool and recent age out', async () => {
  const dir = await tmp();
  const v1 = join(dir, 'v1.json');
  await writeFile(v1, JSON.stringify({ version: 1, lastBriefing: '2026-12-08', sent: { a: '2026-12-08T12:00:00Z' } }));
  const state = await loadState(v1);
  assert.deepEqual(state, { ...emptyState(), lastBriefing: '2026-12-08', sent: { a: '2026-12-08T12:00:00Z' } });

  const now = new Date('2026-12-09T12:00:00Z');
  const days = (n) => new Date(now.getTime() - n * 86_400_000).toISOString();
  const pruned = prune({
    ...emptyState(),
    seen: { old: days(5), fresh: days(1) },
    pool: { old: { scoredAt: days(3) }, fresh: { scoredAt: days(0.5) } },
    recent: [{ title: 'old', at: days(8) }, { title: 'fresh', at: days(6) }], // a week of told stories
  }, now);
  assert.deepEqual(Object.keys(pruned.seen), ['fresh']);
  assert.deepEqual(Object.keys(pruned.pool), ['fresh']);
  assert.deepEqual(pruned.recent.map((r) => r.title), ['fresh']);

  const path = join(dir, 'v2.json');
  await saveState(path, pruned);
  assert.deepEqual(await loadState(path), pruned);
});
