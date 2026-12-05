import pLimit from "p-limit";
import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { Telegraf } from "telegraf";
import { prisma } from "../../db.js";
import { logger } from "../../logger.js";
import { normalizeLanguage, translate } from "../../i18n/index.js";
import { getTermWindow } from "../modeus/client.js";
import { calendarApi, calendarTimeZone, eventBody, newEventColor, statusOf, withRetry } from "./client.js";

const subscriptionLimit = pLimit(4);
const eventLimit = pLimit(4);
const subscriptionQueues = new Map<number, Promise<unknown>>();
type Subscription = Prisma.SubscriptionGetPayload<{ include: { user: true } }>;
const pendingInsert = "pending";

export function withSubscriptionLock<T>(id: number, operation: () => Promise<T>): Promise<T> {
  const previous = subscriptionQueues.get(id) ?? Promise.resolve();
  const current = previous.then(operation, operation);
  subscriptionQueues.set(id, current);
  return current.finally(() => {
    if (subscriptionQueues.get(id) === current) subscriptionQueues.delete(id);
  });
}

export async function syncAll(bot: Telegraf, subscriptionIds?: number[], window = getTermWindow()): Promise<void> {
  const subscriptions = await prisma.subscription.findMany({
    where: subscriptionIds ? { id: { in: subscriptionIds } } : { user: { googleToken: { not: null } } },
    select: { id: true },
  });
  const results = await Promise.allSettled(subscriptions.map(({ id }) =>
    withSubscriptionLock(id, () => subscriptionLimit(async () => {
      // Reload after taking the lock: a preceding run may have created a calendar.
      const subscription = await prisma.subscription.findUnique({ where: { id }, include: { user: true } });
      if (!subscription) return;
      if (!subscription.user.googleToken) return;
      try {
        await syncSubscription(bot, subscription, window);
      } catch (error) {
        logger.error({ err: error, subscriptionId: id }, "Subscription sync failed");
        throw error;
      }
    })),
  ));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) {
    const errors = failures.map((result) => result.reason as unknown);
    logger.error({ err: new AggregateError(errors) }, "Calendar synchronization failed");
    throw new AggregateError(errors, `${failures.length} subscription syncs failed`);
  }
}

async function ensureCalendar(subscription: Subscription) {
  const calendar = calendarApi(subscription.user.googleToken!);
  if (subscription.calendarId) {
    try {
      const { data } = await withRetry(() => calendar.calendarList.get({ calendarId: subscription.calendarId! }));
      if (data.accessRole === "owner" && !data.primary) {
        if (subscription.calendarName && subscription.calendarName !== data.summary) {
          await withRetry(() => calendar.calendars.patch({
            calendarId: subscription.calendarId!, requestBody: { summary: subscription.calendarName },
          }));
        }
        return { calendar, calendarId: subscription.calendarId };
      }
    } catch (error) {
      if (![404, 410].includes(statusOf(error))) throw error;
    }
  }
  const marker = `${subscription.id}-${subscription.createdAt.toISOString()}`;
  const description = `Modeus subscription ${marker}\nSchedule fields are updated from Modeus. Поля расписания обновляются из Modeus.`;
  // Recover a calendar Google created before a previous run could save its ID.
  let pageToken: string | undefined;
  let calendarId: string | null | undefined;
  do {
    const page = await withRetry(() => calendar.calendarList.list({ minAccessRole: "owner", showHidden: true, ...(pageToken ? { pageToken } : {}) }));
    calendarId = page.data.items?.find((item) => item.accessRole === "owner" && !item.primary
      && item.description === description && item.id !== subscription.calendarId)?.id;
    pageToken = page.data.nextPageToken ?? undefined;
  } while (!calendarId && pageToken);
  if (!calendarId) {
    const created = await calendar.calendars.insert({ requestBody: {
      summary: subscription.calendarName ?? `Modeus: ${subscription.attendeeName}`,
      description,
      timeZone: calendarTimeZone,
    } });
    calendarId = created.data.id;
  }
  if (!calendarId) throw new Error("Google returned no calendar ID");
  await prisma.$transaction([
    prisma.calendarEvent.deleteMany({ where: { subscriptionId: subscription.id } }),
    prisma.systemState.deleteMany({ where: { key: `last_sync:${subscription.id}` } }),
    prisma.subscription.update({ where: { id: subscription.id }, data: { calendarId, googleSyncToken: null } }),
  ]);
  subscription.googleSyncToken = null;
  return { calendar, calendarId };
}

export async function syncSubscription(bot: Telegraf, subscription: Subscription, { start, end } = getTermWindow()): Promise<void> {
  const { calendar, calendarId } = await ensureCalendar(subscription);
  const language = normalizeLanguage(subscription.user.language);
  await reconcileGoogleChanges(subscription, calendar, calendarId);
  const [events, mappings] = await Promise.all([
    prisma.modeusEvent.findMany({ where: { active: true, startsAt: { gte: start, lt: end }, attendeeIds: { array_contains: subscription.attendeeId } } }),
    prisma.calendarEvent.findMany({ where: { subscriptionId: subscription.id } }),
  ]);
  const bySource = new Map(mappings.map((mapping) => [mapping.modeusEventId, mapping]));
  const sourceIds = new Set(events.map((event) => event.id));
  const operations = events.map((event) => eventLimit(async () => {
    const mapping = bySource.get(event.id);
    if (mapping?.deleted) return;
    const body = eventBody({ ...event, teachers: stringArray(event.teachers), attendeeCount: stringArray(event.attendeeIds).length }, language);
    const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const where = { subscriptionId_modeusEventId: { subscriptionId: subscription.id, modeusEventId: event.id } };
    if (mapping?.googleEventId && mapping.syncedHash !== pendingInsert) {
      if (mapping.syncedHash === hash) return;
      try {
        await withRetry(() => calendar.events.patch({ calendarId, eventId: mapping.googleEventId!, requestBody: body }));
      } catch (error) {
        if (![404, 410].includes(statusOf(error))) throw error;
        await prisma.calendarEvent.update({ where, data: { deleted: true, deletionNotified: false } });
        return;
      }
    } else {
      const googleEventId = mapping?.googleEventId ?? randomBytes(16).toString("hex");
      if (!mapping?.googleEventId) {
        await prisma.calendarEvent.upsert({ where,
          create: { subscriptionId: subscription.id, modeusEventId: event.id, googleEventId, syncedHash: pendingInsert, startsAt: event.startsAt },
          update: { googleEventId, syncedHash: pendingInsert, startsAt: event.startsAt },
        });
      }
      const response = await withRetry(async () => {
        try {
          return await calendar.events.insert({ calendarId, requestBody: { ...body, id: googleEventId, colorId: newEventColor(event.typeId) } });
        } catch (error) {
          if (statusOf(error) !== 409) throw error;
          const existing = await calendar.events.get({ calendarId, eventId: googleEventId });
          if (existing.data.status === "cancelled" || existing.data.extendedProperties?.private?.modeusEventId !== event.id) throw error;
          return calendar.events.patch({ calendarId, eventId: googleEventId, requestBody: body });
        }
      });
      if (response.data.id !== googleEventId) throw new Error("Google did not confirm the requested event ID");
      await prisma.calendarEvent.update({ where, data: { syncedHash: hash, startsAt: event.startsAt } });
      return;
    }
    await prisma.calendarEvent.update({ where, data: { syncedHash: hash, startsAt: event.startsAt } });
  }));
  for (const mapping of mappings) {
    if (sourceIds.has(mapping.modeusEventId) || mapping.startsAt < start || mapping.startsAt >= end) continue;
    operations.push(eventLimit(async () => {
      if (mapping.googleEventId && !mapping.deleted) {
        try {
          await withRetry(() => calendar.events.delete({ calendarId, eventId: mapping.googleEventId! }));
        } catch (error) {
          if (![404, 410].includes(statusOf(error))) throw error;
        }
      }
      await prisma.calendarEvent.deleteMany({ where: { id: mapping.id } });
    }));
  }
  const results = await Promise.allSettled(operations);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Event writes failed");
  await prisma.systemState.upsert({ where: { key: `last_sync:${subscription.id}` },
    create: { key: `last_sync:${subscription.id}`, value: new Date().toISOString() }, update: { value: new Date().toISOString() },
  });
  await notifyDeletions(bot, subscription, start, end).catch((error: unknown) => {
    logger.warn({ err: error, subscriptionId: subscription.id }, "Calendar deletion notification failed");
  });
}

async function reconcileGoogleChanges(subscription: Subscription, calendar: ReturnType<typeof calendarApi>, calendarId: string): Promise<void> {
  let syncToken = subscription.googleSyncToken ?? undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let pageToken: string | undefined;
      let nextSyncToken: string | undefined;
      const seen = new Set<string>();
      const pages = new Set<string>();
      const mappings = await prisma.calendarEvent.findMany({ where: { subscriptionId: subscription.id, deleted: false, googleEventId: { not: null } }, include: { modeusEvent: true } });
      const byGoogleId = new Map(mappings.map((mapping) => [mapping.googleEventId, mapping]));
      do {
        const page = await withRetry(() => calendar.events.list({ calendarId, showDeleted: true, maxResults: 2500,
          ...(syncToken ? { syncToken } : {}), ...(pageToken ? { pageToken } : {}),
        }));
        for (const event of page.data.items ?? []) {
          if (!event.id) continue;
          seen.add(event.id);
          const mapping = byGoogleId.get(event.id);
          if (!mapping) continue;
          if (event.status === "cancelled") {
            await prisma.calendarEvent.update({ where: { id: mapping.id }, data: { deleted: true, deletionNotified: false } });
          } else if (mapping.syncedHash !== pendingInsert) {
            const source = mapping.modeusEvent;
            const expected = eventBody({ ...source, teachers: stringArray(source.teachers), attendeeCount: stringArray(source.attendeeIds).length }, normalizeLanguage(subscription.user.language));
            const changed = event.summary !== expected.summary || event.description !== expected.description || event.location !== expected.location
              || Date.parse(event.start?.dateTime ?? "") !== source.startsAt.getTime() || Date.parse(event.end?.dateTime ?? "") !== source.endsAt.getTime();
            if (changed) await prisma.calendarEvent.update({ where: { id: mapping.id }, data: { syncedHash: "" } });
          }
        }
        pageToken = page.data.nextPageToken ?? undefined;
        nextSyncToken = page.data.nextSyncToken ?? undefined;
        if (pageToken && pages.has(pageToken)) throw new Error("Google Calendar pagination did not advance");
        if (pageToken) pages.add(pageToken);
      } while (pageToken);
      if (!nextSyncToken) throw new Error("Google Calendar returned no next sync token");
      // A full listing also detects deletions whose tombstones have expired.
      if (!syncToken) {
        for (const mapping of mappings) {
          if (mapping.syncedHash !== pendingInsert && !seen.has(mapping.googleEventId!)) {
            await prisma.calendarEvent.update({ where: { id: mapping.id }, data: { deleted: true, deletionNotified: false } });
          }
        }
      }
      if (nextSyncToken) await prisma.subscription.update({ where: { id: subscription.id }, data: { googleSyncToken: nextSyncToken } });
      return;
    } catch (error) {
      if (statusOf(error) !== 410 || attempt > 0) throw error;
      syncToken = undefined;
      await prisma.subscription.update({ where: { id: subscription.id }, data: { googleSyncToken: null } });
    }
  }
}

async function notifyDeletions(bot: Telegraf, subscription: Subscription, start: Date, end: Date) {
  const language = normalizeLanguage(subscription.user.language);
  const mappings = await prisma.calendarEvent.findMany({ where: { subscriptionId: subscription.id, deleted: true, deletionNotified: false, startsAt: { gte: start, lt: end } }, include: { modeusEvent: true } });
  for (const mapping of mappings) {
    await bot.telegram.sendMessage(subscription.user.telegramId, translate(language, "eventDeleted", {
      name: mapping.modeusEvent.name.slice(0, 1000), calendar: subscription.calendarName ?? `Modeus: ${subscription.attendeeName}`,
    }), { reply_markup: { inline_keyboard: [[
      { text: translate(language, "recoverEvent"), callback_data: `recover:${subscription.id}:${mapping.id}` },
      { text: translate(language, "keepDeleted"), callback_data: `keep:${subscription.id}:${mapping.id}` },
    ]] } });
    await prisma.calendarEvent.update({ where: { id: mapping.id }, data: { deletionNotified: true } });
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
