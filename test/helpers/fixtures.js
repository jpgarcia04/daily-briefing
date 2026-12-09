import { parseProfile } from '../../src/config.js';

export const NOW = new Date('2026-12-09T12:00:00Z');
export const hoursAgo = (h) => new Date(NOW.getTime() - h * 3_600_000);

export const profile = parseProfile(`
name: JP
topics:
  football:
    label: Fútbol
    emoji: ⚽
    max_items: 3
    threshold: 6
    interest: Barça primero.
    always_tags: [fichaje, lesion]
    always_max: 1
  ai:
    label: IA
    emoji: 🤖
    max_items: 2
    threshold: 7
    interest: Solo lanzamientos.
  politics:
    label: Política
    emoji: 🏛️
    max_items: 1
    threshold: 9
    prefilter_cap: 2
    interest: Solo lo muy relevante.
llm:
  briefing: [primary, backup]
  providers:
    primary: { api: gemini, model: gemini-test }
    backup: { api: groq, model: groq-test, max_items_per_call: 2, gap_seconds: 1 }
`);

let seq = 0;
/** Builds an Item with sensible defaults. */
export function item(overrides = {}) {
  seq++;
  return {
    sourceId: `src-${seq}`,
    topic: 'ai',
    official: false,
    title: `Noticia sobre asunto${seq} y tema${seq} concreto${seq}`,
    url: `https://x.test/${seq}`,
    publishedAt: hoursAgo(2),
    summary: '',
    publisher: `Medio ${seq}`,
    ...overrides,
  };
}

/** Wraps candidates the way prefilter would. */
export const candidate = (overrides = {}) => {
  const base = item(overrides);
  return { key: base.url, sources: 1, objective: 1, ...base, ...overrides };
};

/** Fake OpenAI-compatible chat endpoint that answers with `reply(requestBody)`. */
export function fakeLlm(replyFor, { status = 200 } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body, headers: init.headers });
    if (status !== 200) return new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), { status });
    const content = typeof replyFor === 'function' ? replyFor(body, calls.length) : replyFor;
    return new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));
  };
  return { impl, calls };
}

/** Number of news lines (id fields) in a scoring request. */
export const batchSize = (body) => (body.messages[1].content.match(/"id":/g) ?? []).length;
