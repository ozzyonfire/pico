import { defineAgent } from '@pico-agent/core';
import { telegram } from '@pico-agent/core/telegram';

// Optional: with TELEGRAM_BOT_TOKEN set, the household talks to the agent in Telegram. Only the chats listed in
// SMART_HOME_TELEGRAM_CHATS (comma-separated chat ids) may use it: a bot that controls a house must not be open. A chat
// that is not listed is told its id, so the first message to a new bot shows what to add.
const chats = (process.env.SMART_HOME_TELEGRAM_CHATS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
const onTelegram = Boolean(process.env.TELEGRAM_BOT_TOKEN);
// The first listed chat is the household's: the evening check speaks there, so it (and any approval it needs) arrives
// in Telegram. Otherwise it speaks in the main conversation.
const household = onTelegram && chats[0] ? { conversation: `telegram:${chats[0]}` } : {};

// Tools come from tools/*.ts and instructions from instructions.md (see loadAgent).
export default defineAgent({
  name: 'smart-home',
  model: process.env.PICO_MODEL ?? 'anthropic/claude-sonnet-5-5',
  maxTurns: 10,
  // The agent acts on its own at these times, as if asked; it runs (or catches up) whenever the agent is running.
  schedules: [{ name: 'evening-check', daily: '22:00', message: 'Evening check: are any lights still on? Say which, briefly.', ...household }],
  channels: onTelegram ? [telegram({ allow: chats })] : [],
});
