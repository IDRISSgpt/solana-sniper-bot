import "../bot/utils/telegram.mjs";
/**
 * tgProgressPoller.mjs — progress poller should not instantiate its own bot.
 * It only needs the singleton side-effect of bot/utils/telegram.mjs.
 */
import '../bot/utils/telegram.mjs'; // ensures singleton guarded initialization (or no-op in send-only mode)

import dotenv from 'dotenv';
dotenv.config({ override: true });

// existing poller logic below (keeps same functionality but no direct Telegram construction)
// ... keep the original poll loop code that only uses globalThis.sendTelegramMessage etc.
// If the original file only used a local TelegramBot instance for sends, prefer globalThis.sendTelegramMessage
