import { config } from "../config.js";
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { ModeusClient, getTermWindow } from "../services/modeus/client.js";
import { syncAll } from "../services/google/sync.js";
import type { Telegraf } from "telegraf";

const modeus = new ModeusClient();

export async function refreshAndSync(bot: Telegraf, where: { userId?: number; id?: number } = {}): Promise<void> {
  const subscriptions = await prisma.subscription.findMany({
    where: { ...where, user: { googleToken: { not: null } } },
    select: { id: true, attendeeId: true },
  });
  const window = getTermWindow();
  await modeus.fetchAndStoreSchedule([...new Set(subscriptions.map(({ attendeeId }) => attendeeId))], window.start, window.end);

  if (where.userId === undefined && where.id === undefined) {
    try {
      const { count } = await prisma.modeusEvent.deleteMany({
        where: {
          startsAt: { lt: window.start },
          endsAt: { lte: window.start },
          // Keep the source row if a calendar still has this event in the current week or later.
          calendarEvents: { none: { startsAt: { gte: window.start } } },
        },
      });
      if (count) logger.info({ count, cutoff: window.start }, "Purged past Modeus events and their calendar mappings");
    } catch (error) {
      logger.error({ err: error }, "Failed to purge past Modeus events");
    }
  }

  if (!subscriptions.length) return;
  await syncAll(bot, subscriptions.map(({ id }) => id), window);
}

export function startScheduler(bot: Telegraf): () => Promise<void> {
  let running: Promise<void> | undefined;
  const run = () => {
    if (running) {
      logger.warn("Skipping overlapping schedule sync");
      return;
    }
    running = refreshAndSync(bot)
      .catch((error: unknown) => { logger.error({ err: error }, "Scheduled sync failed"); })
      .finally(() => { running = undefined; });
  };

  void run();
  const timer = setInterval(() => void run(), config.SYNC_INTERVAL_MS);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
