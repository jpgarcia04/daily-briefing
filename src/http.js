// @ts-check

export const USER_AGENT =
  'daily-briefing/0.1 (+https://github.com/jpgarcia04/daily-briefing)';

const RETRYABLE = new Set([429, 503]);
const MAX_RETRY_WAIT_MS = 15_000;

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Seconds or HTTP date in Retry-After -> milliseconds (capped).
 * @param {string | null} header
 * @param {number} fallbackMs
 */
export function retryAfterMs(header, fallbackMs) {
  if (!header) return fallbackMs;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : new Date(header).getTime() - Date.now();
  if (!Number.isFinite(ms) || ms < 0) return fallbackMs;
  return Math.min(ms, MAX_RETRY_WAIT_MS);
}

/**
 * Fetches a URL as text with a timeout and a descriptive User-Agent.
 * Retries once on 429/503, honouring Retry-After. Throws on other non-2xx.
 *
 * @param {string} url
 * @param {{ timeoutMs?: number, headers?: Record<string, string>, fetchImpl?: typeof fetch, retries?: number, retryDelayMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function fetchText(
  url,
  { timeoutMs = 20_000, headers = {}, fetchImpl = fetch, retries = 1, retryDelayMs = 5_000 } = {},
) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        ...headers,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) return response.text();

    if (RETRYABLE.has(response.status) && attempt < retries) {
      await response.body?.cancel();
      await sleep(retryAfterMs(response.headers.get('retry-after'), retryDelayMs));
      continue;
    }
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
  }
}
