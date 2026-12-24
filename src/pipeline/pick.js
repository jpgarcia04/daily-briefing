// @ts-check
// Chooses what goes into the briefing and fills the gaps left by repeated stories. The
// last check (retold.js) used to run once, on the final choice: when the best items of a
// topic all told a story already sent, the section came out empty although the pool still
// had others worth telling.
import { selectSections } from './select.js';
import { dropRetold } from './retold.js';

/** @typedef {import('../config.js').Profile} Profile */
/** @typedef {import('../sources/index.js').Item} Item */
/** @typedef {import('../llm/client.js').LlmContext} LlmContext */
/** @typedef {import('./score.js').Scored} Scored */
/** @typedef {import('./select.js').Section} Section */
/** @typedef {import('./retold.js').ToldStory} ToldStory */

/** Checks per briefing, at most. Usually one or two are enough; each one is a small call. */
export const MAX_ROUNDS = 5;

/**
 * Selects, drops what was already told, and selects again from the rest until every chosen
 * item has been checked. Each round only asks about the new ones, compared with the
 * stories already told and with what this briefing already keeps. From the second round
 * on, the sections with gaps also send reserves: on a day when one story fills the pool,
 * going three by three would run out of rounds.
 *
 * If no model answers the first check, the choice stays as it was (a repeat is better than
 * no briefing). A replacement, though, only goes in once checked: it is often one more
 * headline of the story just dropped.
 *
 * @param {Scored[]} scored
 * @param {Item[]} matches
 * @param {Profile} profile
 * @param {ToldStory[]} told Stories already told, oldest first.
 * @param {string[]} chain Provider names, in order.
 * @param {LlmContext} [ctx]
 * @returns {Promise<{ sections: Section[], retold: Set<Scored>, errors: string[] }>}
 */
export async function pickSections(scored, matches, profile, told, chain, ctx = {}) {
  /** @type {Set<Scored>} */
  const retold = new Set();
  /** @type {Set<Scored>} */
  const checked = new Set();
  /** @type {string[]} */
  const errors = [];
  /** @param {Profile} [by] */
  const select = (by = profile) => selectSections(scored.filter((s) => !retold.has(s)), matches, by, { aiUsed: true });
  /** @param {Section[]} from */
  const unchecked = (from) => from.flatMap((s) => s.items).filter((i) => !checked.has(i));

  let sections = select();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const missing = unchecked(sections);
    if (missing.length === 0) break;
    // The chosen ones go first: a reserve that retells one of them is the one to drop.
    const reserves = round === 0 ? [] : unchecked(select(widened(profile, new Set(missing.map((i) => i.topic)), round + 1)));
    const pending = [...new Set([...missing, ...reserves])];
    // Without a topic, a kept story is compared with every section.
    const kept = sections.flatMap((s) => s.items).filter((i) => checked.has(i)).map((i) => ({ title: i.titleEs || i.title, original: i.title }));
    const check = await dropRetold(pending, [...told, ...kept], profile, chain, ctx);
    errors.push(...check.errors);
    const unanswered = check.model === null && check.errors.length > 0;
    if (unanswered && round > 0) break;
    for (const item of check.kept) checked.add(item);
    for (const { item } of check.retold) retold.add(item);
    sections = select();
  }

  for (const section of sections) section.items = section.items.filter((i) => checked.has(i));
  return { sections: sections.filter((s) => s.items.length > 0 || s.matches.length > 0), retold, errors };
}

/**
 * The profile with `times` more room in these topics.
 * @param {Profile} profile
 * @param {Set<string>} topics
 * @param {number} times
 * @returns {Profile}
 */
function widened(profile, topics, times) {
  const entries = Object.entries(profile.topics)
    .filter(([name]) => topics.has(name))
    .map(([name, t]) => [name, { ...t, max_items: t.max_items * times, ...(t.max_per_source ? { max_per_source: t.max_per_source * times } : {}) }]);
  return { ...profile, topics: Object.fromEntries(entries) };
}
