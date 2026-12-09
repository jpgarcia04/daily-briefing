// @ts-check
import { readTelegramConfig, sendMessage } from '../src/telegram.js';

const now = new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });
const text = `🎩 Hola, soy Alfred. Ya estoy funcionando.\n\n${now} (hora de Madrid)`;

try {
  const { token, chatId } = readTelegramConfig();
  const { messageId } = await sendMessage({ token, chatId, text });
  console.log(`Message sent (id ${messageId}).`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
