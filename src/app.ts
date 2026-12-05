import { Telegraf } from "telegraf";
import { config } from "./config.js";
import { prisma } from "./db.js";
import { logger } from "./logger.js";
import { startOAuthServer } from "./server/oauth.js";
import { registerBotUi } from "./bot/ui.js";
import { startScheduler } from "./jobs/scheduler.js";
import { normalizeLanguage, translate } from "./i18n/index.js";

export async function startApplication(): Promise<void> {
  const bot = new Telegraf(config.TELEGRAM_TOKEN);
  bot.catch(async (error, ctx) => {
    logger.error({ err: error, updateId: ctx.update.update_id }, "Bot update failed");
    let language = normalizeLanguage(ctx.from?.language_code);
    try {
      if (ctx.from) {
        const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from.id) }, select: { language: true } });
        if (user) language = normalizeLanguage(user.language);
      }
    } catch (lookupError) {
      logger.error({ err: lookupError }, "Unable to load error message language");
    }
    try {
      if (ctx.chat) await ctx.reply(translate(language, "error"));
    } catch (replyError) {
      logger.error({ err: replyError }, "Unable to send bot error message");
    }
  });
  registerBotUi(bot);
  // Fail before accepting traffic or launching polling if any required table or column is missing.
  await Promise.all([
    prisma.user.findFirst({ where: { id: -1 } }),
    prisma.subscription.findFirst({ where: { id: -1 } }),
    prisma.modeusEvent.findFirst({ where: { id: "" } }),
    prisma.calendarEvent.findFirst({ where: { id: -1 } }),
    prisma.oAuthState.findFirst({ where: { state: "" } }),
    prisma.systemState.findFirst({ where: { key: "" } }),
  ]);
  bot.botInfo = await bot.telegram.getMe();
  const server = await startOAuthServer(bot);
  let stopScheduler: (() => Promise<void>) | undefined;
  let stopping = false;
  const stop = async (signal: string, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "Stopping application");
    const schedulerStopped = stopScheduler?.();
    try {
      // Launch can fail before Telegraf has created its polling instance.
      bot.stop(signal);
    } catch (error) {
      logger.debug({ err: error }, "Telegram polling was not running");
    }
    const results = await Promise.allSettled([server.close(), schedulerStopped]);
    await prisma.$disconnect().catch((error: unknown) => {
      logger.error({ err: error }, "Database disconnect failed");
      exitCode = 1;
    });
    for (const result of results) {
      if (result.status === "rejected") {
        logger.error({ err: result.reason }, "Application cleanup failed");
        exitCode = 1;
      }
    }
    process.exit(exitCode);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
  stopScheduler = startScheduler(bot);
  // In long-polling mode launch resolves only after the bot stops.
  void bot.launch().catch(async (error) => {
    logger.error({ err: error }, "Telegram bot failed");
    await stop("BOT_FAILURE", 1);
  });
  logger.info("Telegram bot and scheduler starting");
}
