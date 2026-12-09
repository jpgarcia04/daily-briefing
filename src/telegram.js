// @ts-check
import { visibleLength } from './lib/html.js';

const API_BASE = 'https://api.telegram.org';
const MAX_MESSAGE_LENGTH = 4096;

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
 * Sends a text message to a Telegram chat.
 *
 * @param {object} params
 * @param {string} params.token Bot token.
 * @param {string} params.chatId Target chat id.
 * @param {string} params.text Message text (max 4096 characters).
 * @param {'HTML' | 'MarkdownV2'} [params.parseMode]
 * @param {boolean} [params.silent] Deliver without sound or vibration.
 * @param {typeof fetch} [params.fetchImpl] Injected for tests.
 * @returns {Promise<{ messageId: number }>}
 */
export async function sendMessage({ token, chatId, text, parseMode, silent = false, fetchImpl = fetch }) {
  if (!text) throw new Error('Message text is empty');
  // Telegram counts the text after parsing entities: tags and long link URLs do not count.
  const length = parseMode === 'HTML' ? visibleLength(text) : text.length;
  if (length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Message is ${length} characters; Telegram allows ${MAX_MESSAGE_LENGTH}`);
  }

  const body = { chat_id: chatId, text, disable_web_page_preview: true };
  if (parseMode) body.parse_mode = parseMode;
  if (silent) body.disable_notification = true;

  const response = await fetchImpl(`${API_BASE}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });

  /** @type {any} */
  let data;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data?.ok) {
    // Telegram's description never includes the token, so it is safe to log.
    const description = data?.description ?? response.statusText;
    throw new Error(`Telegram sendMessage failed (${response.status}): ${description}`);
  }

  return { messageId: data.result.message_id };
}
