// @ts-check

export const USER_AGENT =
  'daily-briefing/0.1 (+https://github.com/jpgarcia04/daily-briefing)';

/**
 * Fetches a URL as text with a timeout and a descriptive User-Agent.
 * Throws on non-2xx responses with the status in the message.
 *
 * @param {string} url
 * @param {{ timeoutMs?: number, headers?: Record<string, string>, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<string>}
 */
export async function fetchText(url, { timeoutMs = 20_000, headers = {}, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      ...headers,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
  }
  return response.text();
}
