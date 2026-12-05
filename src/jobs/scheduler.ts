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
  if (!subscriptions.length) return;
  const window = getTermWindow();
  await modeus.fetchAndStoreSchedule([...new Set(subscriptions.map(({ attendeeId }) => attendeeId))], window.start, window.end);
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
