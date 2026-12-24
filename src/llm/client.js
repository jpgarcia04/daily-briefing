// @ts-check

/** @typedef {import('../config.js').ProviderConfig} ProviderConfig */

const ENDPOINTS = {
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    keyEnv: 'GEMINI_API_KEY',
  },
  groq: {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    keyEnv: 'GROQ_API_KEY',
  },
};

/**
 * @typedef {object} ChatMessage
 * @property {'system' | 'user' | 'assistant'} role
 * @property {string} content
 */

/**
 * @typedef {object} LlmContext
 * @property {NodeJS.ProcessEnv} [env]
 * @property {typeof fetch} [fetchImpl]
 * @property {(ms: number) => Promise<void>} [sleepImpl]
 */

const RETRYABLE = new Set([429, 500, 503]);
const RETRY_WAIT_MS = 15_000;

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class LlmError extends Error {}

/**
 * Extracts a JSON object from a model reply, tolerating Markdown code fences
 * and text around it.
 * @param {string} text
 * @param {string} [finishReason]
 * @returns {unknown}
 */
export function extractJson(text, finishReason = '') {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : text).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        // fall through
      }
    }
    // One broken entry (a stray quote, a missing comma) should not cost the other 150:
    // our replies are lists of flat objects, so rescue every one that parses on its own.
    const items = [];
    for (const match of candidate.matchAll(/\{[^{}]*\}/g)) {
      try {
        const entry = JSON.parse(match[0]);
        if (entry && typeof entry === 'object' && 'id' in entry) items.push(entry);
      } catch {
        // skip this entry
      }
    }
    if (items.length > 0) return { items, salvaged: true };
    const why = [finishReason && `finish_reason: ${finishReason}`, `${text.length} chars`].filter(Boolean).join(', ');
    throw new LlmError(`Model reply is not valid JSON (${why})`);
  }
}

/**
 * One chat completion against an OpenAI-compatible endpoint, asking for JSON.
 * Retries once on 429/500/503 (overloaded models are common on free tiers).
 * Error messages never include the API key or the reply content.
 *
 * @param {ProviderConfig} provider
 * @param {ChatMessage[]} messages
 * @param {LlmContext} [ctx]
 * @returns {Promise<{ data: unknown, finishReason: string }>}
 */
export async function chatJson(provider, messages, { env = process.env, fetchImpl = fetch, sleepImpl = sleep } = {}) {
  const endpoint = ENDPOINTS[provider.api];
  const key = env[endpoint.keyEnv]?.trim();
  if (!key) throw new LlmError(`Missing ${endpoint.keyEnv} secret`);

  /** @type {Record<string, unknown>} */
  const body = {
    model: provider.model,
    messages,
    temperature: provider.temperature ?? 0.2,
    max_tokens: provider.max_tokens,
    response_format: { type: 'json_object' },
  };
  if (provider.reasoning_effort) body.reasoning_effort = provider.reasoning_effort;

  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(provider.timeout_seconds * 1000),
    });
    const text = await response.text();

    if (!response.ok) {
      if (RETRYABLE.has(response.status) && attempt === 0) {
        const retryAfter = Number(response.headers.get('retry-after'));
        await sleepImpl(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : RETRY_WAIT_MS);
        continue;
      }
      let detail = '';
      try {
        const parsed = JSON.parse(text);
        detail = (Array.isArray(parsed) ? parsed[0] : parsed)?.error?.message ?? '';
      } catch {
        // not JSON
      }
      throw new LlmError(`HTTP ${response.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
    }

    /** @type {any} */
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmError('Response is not valid JSON');
    }
    const choice = data?.choices?.[0];
    const finishReason = String(choice?.finish_reason ?? '');
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new LlmError(`Empty reply${finishReason ? ` (finish_reason: ${finishReason})` : ''}`);
    }
    return { data: extractJson(content, finishReason), finishReason };
  }
}
