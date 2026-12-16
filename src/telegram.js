// @ts-check
import { visibleLength } from './lib/html.js';

const API_BASE = 'https://api.telegram.org';
const MAX_MESSAGE_LENGTH = 4096;
const SEND_ATTEMPTS = 3;
const RETRY_WAIT_MS = 5_000;
const MAX_RETRY_WAIT_MS = 60_000;

/**
 * Reads the Telegram credentials from the environment.
 * Fails with a clear message (never printing the values) if any is missing.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ token: string, chatId: string }}
 */
export function readTelegramConfig(env = process.env) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  const missing = [];
  if (!token) missing.push('TELEGRAM_BOT_TOKEN');
  if (!chatId) missing.push('TELEGRAM_CHAT_ID');
  if (missing.length > 0) {
    throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  }
  return { token: /** @type {string} */ (token), chatId: /** @type {string} */ (chatId) };
}

/**
 * Sends a text message to a Telegram chat. Retries network errors, 429 and 5xx
 * (up to 3 attempts); fails at once on other errors.
 *
 * @param {object} params
 * @param {string} params.token Bot token.
 * @param {string} params.chatId Target chat id.
 * @param {string} params.text Message text (max 4096 characters).
 * @param {'HTML' | 'MarkdownV2'} [params.parseMode]
 * @param {boolean} [params.silent] Deliver without sound or vibration.
 * @param {typeof fetch} [params.fetchImpl] Injected for tests.
 * @param {(ms: number) => Promise<void>} [params.sleepImpl] Injected for tests.
 * @returns {Promise<{ messageId: number }>}
 */
export async function sendMessage({ token, chatId, text, parseMode, silent = false, fetchImpl = fetch, sleepImpl }) {
  if (!text) throw new Error('Message text is empty');
  // Telegram counts the text after parsing entities: tags and long link URLs do not count.
  const length = parseMode === 'HTML' ? visibleLength(text) : text.length;
  if (length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Message is ${length} characters; Telegram allows ${MAX_MESSAGE_LENGTH}`);
  }

  const body = { chat_id: chatId, text, disable_web_page_preview: true };
  if (parseMode) body.parse_mode = parseMode;
  if (silent) body.disable_notification = true;

  const sleep = sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    /** @type {Response} */
    let response;
    try {
      response = await fetchImpl(`${API_BASE}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      // Network error or timeout ("fetch failed"). Almost always nothing reached Telegram; a rare
      // duplicate message is better than losing the whole run.
      if (attempt < SEND_ATTEMPTS) {
        await sleep(RETRY_WAIT_MS * attempt);
        continue;
      }
      throw new Error(`Telegram sendMessage failed after ${attempt} attempts: ${error instanceof Error ? error.message : error}`);
    }

    /** @type {any} */
    let data;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.ok && data?.ok) return { messageId: data.result.message_id };

    // 429 says how long to wait; 5xx usually passes. A 4xx (bad HTML, wrong chat) never will.
    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < SEND_ATTEMPTS) {
      const wait = Number(data?.parameters?.retry_after);
      await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait * 1000, MAX_RETRY_WAIT_MS) : RETRY_WAIT_MS * attempt);
      continue;
    }
    // Telegram's description never includes the token, so it is safe to log.
    const description = data?.description ?? response.statusText;
    throw new Error(`Telegram sendMessage failed (${response.status}): ${description}`);
  }
}
