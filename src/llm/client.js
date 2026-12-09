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
 */

export class LlmError extends Error {}

/**
 * Extracts a JSON object from a model reply, tolerating ```json fences
 * and text around it.
 * @param {string} text
 * @returns {unknown}
 */
export function extractJson(text) {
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
    throw new LlmError('Model reply is not valid JSON');
  }
}

/**
 * One chat completion against an OpenAI-compatible endpoint, asking for JSON.
 * Error messages never include the API key.
 *
 * @param {ProviderConfig} provider
 * @param {ChatMessage[]} messages
 * @param {LlmContext} [ctx]
 * @returns {Promise<unknown>} Parsed JSON object from the reply.
 */
export async function chatJson(provider, messages, { env = process.env, fetchImpl = fetch } = {}) {
  const endpoint = ENDPOINTS[provider.api];
  const key = env[endpoint.keyEnv]?.trim();
  if (!key) throw new LlmError(`Missing ${endpoint.keyEnv} secret`);

  const response = await fetchImpl(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: provider.model,
      messages,
      temperature: 0.2,
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(provider.timeout_seconds * 1000),
  });

  const text = await response.text();
  if (!response.ok) {
    let detail = '';
    try {
      const body = JSON.parse(text);
      detail = (Array.isArray(body) ? body[0] : body)?.error?.message ?? '';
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
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    const reason = data?.choices?.[0]?.finish_reason;
    throw new LlmError(`Empty reply${reason ? ` (finish_reason: ${reason})` : ''}`);
  }
  return extractJson(content);
}
