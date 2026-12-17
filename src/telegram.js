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
 * @param {number} [params.replyTo] Message id this one answers (shown as a reply in the chat).
 * @param {typeof fetch} [params.fetchImpl] Injected for tests.
 * @param {(ms: number) => Promise<void>} [params.sleepImpl] Injected for tests.
 * @returns {Promise<{ messageId: number }>}
 */
export async function sendMessage({ token, chatId, text, parseMode, silent = false, replyTo, fetchImpl = fetch, sleepImpl }) {
  if (!text) throw new Error('Message text is empty');
  // Telegram counts the text after parsing entities: tags and long link URLs do not count.
  const length = parseMode === 'HTML' ? visibleLength(text) : text.length;
  if (length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Message is ${length} characters; Telegram allows ${MAX_MESSAGE_LENGTH}`);
  }

  /** @type {Record<string, unknown>} */
  const body = { chat_id: chatId, text, disable_web_page_preview: true };
  if (parseMode) body.parse_mode = parseMode;
  if (silent) body.disable_notification = true;
  if (replyTo) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };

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

/**
 * A text message the user wrote to the bot.
 * @typedef {object} IncomingMessage
 * @property {number} updateId
 * @property {number} id Telegram message id.
 * @property {string} text
 * @property {Date} date
 * @property {number | null} replyTo Id of the bot message it answers, if any.
 * @property {string | null} quote Part of that message the user quoted, if any.
 * @property {string | null} replyText Text of the message it answers, if any.
 */

/**
 * Reads the messages waiting for the bot (Telegram keeps them about 24 hours) without
 * waiting for new ones. Only text messages from `chatId` are returned: anyone can write
 * to a bot, and Alfred only listens to its owner. `nextOffset` acknowledges everything
 * read, including what was ignored.
 *
 * @param {object} params
 * @param {string} params.token
 * @param {string} params.chatId
 * @param {number} [params.offset] First update id not handled yet.
 * @param {typeof fetch} [params.fetchImpl]
 * @returns {Promise<{ messages: IncomingMessage[], nextOffset: number | undefined }>}
 */
export async function getUpdates({ token, chatId, offset, fetchImpl = fetch }) {
  const params = new URLSearchParams({ timeout: '0', allowed_updates: JSON.stringify(['message']) });
  if (offset) params.set('offset', String(offset));
  const response = await fetchImpl(`${API_BASE}/bot${token}/getUpdates?${params}`, { signal: AbortSignal.timeout(15_000) });
  /** @type {any} */
  let data = null;
  try {
    data = await response.json();
  } catch {
    // handled below
  }
  if (!response.ok || !data?.ok) {
    throw new Error(`Telegram getUpdates failed (${response.status}): ${data?.description ?? response.statusText}`);
  }
  /** @type {IncomingMessage[]} */
  const messages = [];
  let last;
  for (const update of data.result ?? []) {
    last = Math.max(last ?? 0, update.update_id);
    const m = update.message;
    if (!m || String(m.chat?.id) !== String(chatId) || typeof m.text !== 'string' || !m.text.trim()) continue;
    messages.push({
      updateId: update.update_id,
      id: m.message_id,
      text: m.text.trim(),
      date: new Date(m.date * 1000),
      replyTo: m.reply_to_message?.message_id ?? null,
      quote: m.quote?.text ?? null,
      replyText: m.reply_to_message?.text ?? null,
    });
  }
  return { messages, nextOffset: last == null ? undefined : last + 1 };
}
