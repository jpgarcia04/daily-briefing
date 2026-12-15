// @ts-check

// Words that carry no fact: articles, prepositions, auxiliaries (Spanish and English).
const STOP = new Set(
  `el la los las un una unos unas lo al del de en por para con sin sobre tras entre hasta desde ante bajo
  y o u e ni que se su sus le les mas pero como cuando donde ya muy tambien este esta estos estas ese esa
  es son ha han ser fue sido era hay tiene tienen todo toda todos todas otro otra nuevo nueva
  the a an of in on for to with and or but is are was were be been has have its it this that by at from as`
    .split(/\s+/)
    .filter(Boolean),
);

/** @param {string} text */
const words = (text) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2 && !STOP.has(w))
    // A rough stem, so "caída"/"cae" or "lesión"/"lesionado" do not count as new.
    .map((w) => (/^\d/.test(w) ? w : w.slice(0, 5)));

/**
 * Whether a summary tells something the headline does not, rather than saying the
 * headline again with other words. Models do the latter when they only got a headline.
 * @param {string} summary
 * @param {string} title
 */
export function addsToTitle(summary, title) {
  const said = new Set(words(title));
  const own = words(summary);
  if (own.length === 0) return false;
  const fresh = new Set(own.filter((w) => !said.has(w)));
  return fresh.size >= 6 && fresh.size / new Set(own).size >= 0.6;
}
