import { randomBytes } from "node:crypto";
import { Markup, type Context, type Telegraf } from "telegraf";
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { normalizeLanguage, translate, type Language } from "../i18n/index.js";
import { calendarApi, calendarTimeZone, createAuthorizationUrl, googleFailureDetails, isGoogleAuthorizationError, statusOf, withRetry } from "../services/google/client.js";
import { ModeusClient, getTermWindow } from "../services/modeus/client.js";
import { syncSubscription, withSubscriptionLock } from "../services/google/sync.js";
import { refreshAndSync } from "../jobs/scheduler.js";
import { backButton, button, buttonLabel, mainMenu } from "./keyboards.js";

type UserRow = NonNullable<Awaited<ReturnType<typeof prisma.user.findUnique>>>;
type Person = { id: string; name: string };
type Step =
  | { type: "search" }
  | { type: "choices"; people: Person[] }
  | { type: "add"; person: Person }
  | { type: "rename" | "unlink" | "rebuild"; subscriptionId: number; calendarId: string | null }
  | { type: "disconnect" };
type Flow = Step & { nonce: string; expiresAt: number };

const flows = new Map<number, Flow>();
const modeus = new ModeusClient();
const pageSize = 8;

function setFlow(id: number, step: Step): Flow {
  const flow = { ...step, nonce: randomBytes(9).toString("base64url"), expiresAt: Date.now() + 10 * 60_000 };
  flows.set(id, flow);
  return flow;
}

async function ensureUser(ctx: Context): Promise<UserRow> {
  const telegramId = String(ctx.from!.id);
  return prisma.user.upsert({
    where: { telegramId },
    create: { telegramId, language: normalizeLanguage(ctx.from?.language_code) },
    update: {},
  });
}

function menu(user: UserRow) {
  return mainMenu(normalizeLanguage(user.language));
}

function calendarName(subscription: { calendarName: string | null; attendeeName: string }): string {
  return subscription.calendarName ?? "Modeus: " + subscription.attendeeName;
}

function status(user: UserRow): string {
  const language = normalizeLanguage(user.language);
  return translate(language, "googleStatus", {
    status: translate(language, user.googleToken ? "connected" : "notConnected"),
  });
}

function googleKeyboard(user: UserRow) {
  const language = normalizeLanguage(user.language);
  return Markup.inlineKeyboard([
    [user.googleToken
      ? button(language, "sync", "ui:sync")
      : button(language, "connectGoogle", "ui:connect-google")],
    [button(language, "manageCalendars", "ui:profiles")],
    ...(user.googleToken ? [[button(language, "disconnectGoogle", "ui:disconnect")]] : []),
    [button(language, "back", "ui:home")],
  ]);
}

function settingsKeyboard(language: Language) {
  return Markup.inlineKeyboard([
    [button(language, "language", "ui:language")],
    [button(language, "back", "ui:home")],
  ]);
}

async function showScreen(ctx: Context, text: string, keyboard: ReturnType<typeof Markup.inlineKeyboard>) {
  if (ctx.callbackQuery) {
    try {
      return await ctx.editMessageText(text, keyboard);
    } catch (error) {
      if ((error as { description?: string }).description?.includes("message is not modified")) return;
    }
  }
  return ctx.reply(text, keyboard);
}

async function showHome(ctx: Context) {
  const user = await ensureUser(ctx);
  await showScreen(ctx, translate(normalizeLanguage(user.language), "menu"), menu(user));
}

function confirmKeyboard(language: Language, flow: Flow, back: string) {
  return Markup.inlineKeyboard([
    [button(language, "confirm", "confirm:" + flow.nonce), button(language, "cancel", back)],
  ]);
}

function label(value: string) {
  return Array.from(value).slice(0, 64).join("");
}

function runInBackground(ctx: Context, user: UserRow, work: () => Promise<unknown>) {
  void work().catch(async (error: unknown) => {
    logger.error({ err: error, ...googleFailureDetails(error) }, "Telegram operation failed");
    const language = normalizeLanguage(user.language);
    if (isGoogleAuthorizationError(error)) {
      await ctx.reply(translate(language, "googleAccessRejected"), googleKeyboard(user));
    } else {
      await ctx.reply(translate(language, "syncFailed"), menu(user));
    }
  }).catch((error: unknown) => logger.warn({ err: error }, "Telegram status reply failed"));
}

export function registerBotUi(bot: Telegraf): void {
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    const now = Date.now();
    for (const [id, flow] of flows) {
      if (flow.expiresAt <= now) flows.delete(id);
    }
    const callback = ctx.callbackQuery && "data" in ctx.callbackQuery ? ctx.callbackQuery.data : "";
    if ((ctx.text?.startsWith("/") || (callback && !/^(?:choose|confirm):/.test(callback)))) {
      flows.delete(ctx.from.id);
    }
    return next();
  });

  async function sendKeyboardAction(ctx: Context, handler: (context: Context) => Promise<unknown>) {
    await ctx.answerCbQuery().catch((error: unknown) => logger.debug({ err: error }, "Telegram callback could not be acknowledged"));
    await handler(ctx);
  }

  async function inviteSearch(ctx: Context) {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    setFlow(ctx.from!.id, { type: "search" });
    await showScreen(ctx, translate(language, "searchPrompt"), backButton(language, "ui:profiles"));
  }

  async function connect(ctx: Context) {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    if (user.googleToken) return ctx.reply(translate(language, "alreadyConnected"), googleKeyboard(user));
    const url = await createAuthorizationUrl(user.id);
    return showScreen(ctx, translate(language, "googleLinkInstructions"), Markup.inlineKeyboard([
      [Markup.button.url(buttonLabel(language, "openGoogle"), url)],
      [button(language, "back", "ui:google")],
    ]));
  }

  async function languagePicker(ctx: Context) {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    await showScreen(ctx, translate(language, "chooseLanguage"), Markup.inlineKeyboard([
      [Markup.button.callback("Русский", "lang:ru"), Markup.button.callback("English", "lang:en")],
      [button(language, "back", "ui:settings")],
    ]));
  }

  async function help(ctx: Context) {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    await showScreen(ctx, translate(language, "helpText"), backButton(language));
  }

  async function showProfiles(ctx: Context, page = 0) {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    const subscriptions = await prisma.subscription.findMany({ where: { userId: user.id }, orderBy: { id: "asc" }, skip: page * pageSize, take: pageSize + 1 });
    if (!subscriptions.length && page > 0) return showProfiles(ctx);
    const rows = subscriptions.slice(0, pageSize).map((subscription) => {
      const name = subscription.calendarName
        ? `${subscription.calendarName} · ${subscription.attendeeName}`
        : subscription.attendeeName;
      return [Markup.button.callback(label(name), "profile:" + subscription.id)];
    });
    const navigation = [];
    if (page > 0) navigation.push(button(language, "previousPage", "profiles:" + (page - 1)));
    if (subscriptions.length > pageSize) navigation.push(button(language, "nextPage", "profiles:" + (page + 1)));
    if (navigation.length) rows.push(navigation);
    rows.push([button(language, "addProfile", "ui:add-profile")], [button(language, "back", "ui:home")]);
    const hint = subscriptions.length ? "subscriptionsHint" : "noProfiles";
    return showScreen(ctx, buttonLabel(language, "profiles") + "\n\n" + translate(language, hint), Markup.inlineKeyboard(rows));
  }

  async function manualSync(ctx: Context) {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    if (!user.googleToken) return ctx.reply(status(user), googleKeyboard(user));
    if (!await prisma.subscription.count({ where: { userId: user.id } })) {
      return ctx.reply(translate(language, "noProfiles"), Markup.inlineKeyboard([
        [button(language, "addProfile", "ui:add-profile")],
        [button(language, "back", "ui:google")],
      ]));
    }
    await ctx.reply(translate(language, "syncStarted"));
    runInBackground(ctx, user, async () => {
      await refreshAndSync(bot, { userId: user.id });
      await ctx.reply(translate(language, "syncDone"), googleKeyboard(user));
    });
  }

  async function restore(ctx: Context, subscriptionId?: number, mappingId?: number) {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    if (!user.googleToken) return ctx.reply(status(user), googleKeyboard(user));
    const targets = await prisma.subscription.findMany({ where: { userId: user.id, ...(subscriptionId === undefined ? {} : { id: subscriptionId }) } });
    if (!targets.length) return ctx.reply(translate(language, "noProfiles"), menu(user));
    runInBackground(ctx, user, async () => {
      const window = getTermWindow();
      await modeus.fetchAndStoreSchedule([...new Set(targets.map((target) => target.attendeeId))], window.start, window.end);
      let restored = 0;
      for (const target of targets) {
        restored += await withSubscriptionLock(target.id, async () => {
          const subscription = await prisma.subscription.findFirst({ where: { id: target.id, userId: user.id }, include: { user: true } });
          if (!subscription?.user.googleToken) return 0;
          const changed = await prisma.calendarEvent.updateMany({
            where: {
              subscriptionId: subscription.id, deleted: true, ...(mappingId === undefined ? {} : { id: mappingId }),
              modeusEvent: { active: true, startsAt: { gte: window.start, lt: window.end }, attendeeIds: { array_contains: subscription.attendeeId } },
            },
            data: { deleted: false, deletionNotified: false, googleEventId: null },
          });
          if (changed.count) await syncSubscription(bot, subscription, window);
          return changed.count;
        });
      }
      const message = restored ? (mappingId === undefined ? "hiddenRestored" : "eventRecovered") : "noHidden";
      await ctx.reply(translate(language, message), menu(user));
    });
  }

  bot.start(async (ctx) => {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    await showScreen(ctx, translate(language, "menu") + "\n\n" + translate(language, "welcome"), menu(user));
  });
  bot.command("menu", showHome);
  bot.help(help);
  bot.command("info", (ctx) => showProfiles(ctx));
  bot.command(["add_profile", "link_modeus"], inviteSearch);
  bot.command("link_google", connect);
  bot.command("language", languagePicker);
  bot.command("sync", manualSync);
  bot.command("reset_calendar", (ctx) => showProfiles(ctx));
  bot.command("restore_hidden", (ctx) => restore(ctx));
  bot.command("cancel", showHome);

  bot.action("ui:home", (ctx) => sendKeyboardAction(ctx, showHome));
  bot.action("ui:profiles", (ctx) => sendKeyboardAction(ctx, showProfiles));
  bot.action("ui:add-profile", (ctx) => sendKeyboardAction(ctx, inviteSearch));
  bot.action("ui:google", (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    await showScreen(ctx, "📅 " + status(user), googleKeyboard(user));
  }));
  bot.action("ui:connect-google", (ctx) => sendKeyboardAction(ctx, connect));
  bot.action("ui:language", (ctx) => sendKeyboardAction(ctx, languagePicker));
  bot.action("ui:help", (ctx) => sendKeyboardAction(ctx, help));
  bot.action("ui:sync", (ctx) => sendKeyboardAction(ctx, manualSync));
  bot.action(/^profiles:(\d{1,6})$/, (ctx) => sendKeyboardAction(ctx, () => showProfiles(ctx, Number(ctx.match[1]))));

  bot.action("ui:settings", (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    await showScreen(ctx, buttonLabel(language, "settings"), settingsKeyboard(language));
  }));

  bot.action("ui:disconnect", (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    if (!user.googleToken) return ctx.reply(status(user), googleKeyboard(user));
    const flow = setFlow(ctx.from.id, { type: "disconnect" });
    return showScreen(ctx, translate(language, "disconnectConfirm"), confirmKeyboard(language, flow, "ui:google"));
  }));

  bot.action(/^lang:(ru|en)$/, (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(ctx.match[1]);
    await prisma.user.update({ where: { id: user.id }, data: { language } });
    await showScreen(ctx, translate(language, "languageSaved"), settingsKeyboard(language));
  }));

  bot.action(/^(profile|rename|unlink|rebuild|restore):(\d{1,10})$/, (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    const subscription = await prisma.subscription.findFirst({ where: { id: Number(ctx.match[2]), userId: user.id } });
    if (!subscription) return ctx.reply(translate(language, "actionExpired"), menu(user));
    const action = ctx.match[1];
    const id = subscription.id;
    if (action === "profile") {
      const lastSync = await prisma.systemState.findUnique({ where: { key: "last_sync:" + id } });
      const time = Date.parse(lastSync?.value ?? "");
      const date = Number.isFinite(time)
        ? new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short", timeZone: calendarTimeZone }).format(time)
        : translate(language, "neverSynced");
      const name = translate(language, "calendarName", { name: calendarName(subscription) });
      return showScreen(ctx, [subscription.attendeeName, name, status(user), translate(language, "lastSync", { date })].join("\n"),
        Markup.inlineKeyboard([
          [button(language, "renameCalendar", "rename:" + id)],
          ...(user.googleToken && subscription.calendarId ? [
            [button(language, "restoreHidden", "restore:" + id)],
            [button(language, "rebuildCalendar", "rebuild:" + id)],
          ] : []),
          [button(language, "unlinkProfile", "unlink:" + id)],
          [button(language, "back", "ui:profiles")],
        ]),
      );
    }
    if (action === "restore") return restore(ctx, id);
    if (action !== "rename" && action !== "unlink" && action !== "rebuild") return;
    if (action === "rebuild" && (!subscription.calendarId || !user.googleToken)) {
      return ctx.reply(translate(language, "calendarUnavailable"), menu(user));
    }
    const flow = setFlow(ctx.from.id, { type: action, subscriptionId: id, calendarId: subscription.calendarId });
    const back = "profile:" + id;
    if (action === "rename") {
      const prompt = translate(language, "calendarNamePrompt", { name: calendarName(subscription) });
      return showScreen(ctx, prompt, backButton(language, back));
    }
    const message = action === "rebuild" ? "rebuildConfirm" : "unlinkConfirm";
    return showScreen(ctx, translate(language, message, { name: action === "rebuild" ? calendarName(subscription) : subscription.attendeeName }), confirmKeyboard(language, flow, back));
  }));

  bot.action(/^choose:([\w-]{12}):(\d+)$/, (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    const flow = flows.get(ctx.from.id);
    const person = flow?.type === "choices" && flow.nonce === ctx.match[1] ? flow.people[Number(ctx.match[2])] : undefined;
    if (!person) return ctx.reply(translate(language, "actionExpired"), menu(user));
    const selection = setFlow(ctx.from.id, { type: "add", person });
    return showScreen(ctx, translate(language, "confirmProfile", { name: person.name }), confirmKeyboard(language, selection, "ui:add-profile"));
  }));

  bot.action(/^confirm:([\w-]{12})$/, (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    const flow = flows.get(ctx.from.id);
    if (!flow || flow.nonce !== ctx.match[1]) return ctx.reply(translate(language, "actionExpired"), menu(user));
    flows.delete(ctx.from.id);
    if (flow.type === "add") {
      try {
        const profile = await prisma.subscription.create({
          data: { userId: user.id, attendeeId: flow.person.id, attendeeName: flow.person.name },
        });
        await ctx.reply(translate(language, "profileAdded"), menu(user));
        if (user.googleToken) runInBackground(ctx, user, () => refreshAndSync(bot, { userId: user.id, id: profile.id }));
      } catch (error) {
        if ((error as { code?: string }).code !== "P2002") throw error;
        await ctx.reply(translate(language, "profileExists"), menu(user));
      }
    } else if (flow.type === "disconnect") {
      const [updated, , subscriptions] = await prisma.$transaction([
        prisma.user.update({ where: { id: user.id }, data: { googleToken: null } }),
        prisma.oAuthState.deleteMany({ where: { userId: user.id } }),
        prisma.subscription.findMany({ where: { userId: user.id }, select: { id: true } }),
      ]);
      runInBackground(ctx, updated, async () => {
        await Promise.all(subscriptions.map(({ id }) => withSubscriptionLock(id, async () => {})));
        await ctx.reply(translate(language, "googleDisconnected"), googleKeyboard(updated));
      });
    } else if (flow.type === "unlink" || flow.type === "rebuild") {
      if (flow.type === "rebuild") await ctx.reply(translate(language, "rebuildStarted"));
      runInBackground(ctx, user, () => withSubscriptionLock(flow.subscriptionId, async () => {
        const subscription = await prisma.subscription.findFirst({ where: { id: flow.subscriptionId, userId: user.id }, include: { user: true } });
        if (!subscription) return ctx.reply(translate(language, "actionExpired"), menu(user));
        if (flow.type === "unlink") {
          await prisma.$transaction([
            prisma.subscription.delete({ where: { id: subscription.id } }),
            prisma.systemState.deleteMany({ where: { key: "last_sync:" + subscription.id } }),
          ]);
          return ctx.reply(translate(language, "profileRemoved"), menu(subscription.user));
        }
        const { calendarId, user: { googleToken } } = subscription;
        if (!calendarId || calendarId !== flow.calendarId || !googleToken) {
          return ctx.reply(translate(language, "actionExpired"), menu(subscription.user));
        }
        const window = getTermWindow();
        await modeus.fetchAndStoreSchedule([subscription.attendeeId], window.start, window.end);
        const calendar = calendarApi(googleToken);
        try {
          const entry = await withRetry(() => calendar.calendarList.get({ calendarId }));
          if (entry.data.primary || entry.data.accessRole !== "owner") throw new Error("Cannot rebuild this calendar");
          await withRetry(() => calendar.calendars.delete({ calendarId }));
        } catch (error) {
          if (![404, 410].includes(statusOf(error))) throw error;
        }
        // Keep the old ID until its replacement is stored. A crash leaves a recoverable missing calendar.
        await syncSubscription(bot, subscription, window);
        return ctx.reply(translate(language, "rebuildDone"), menu(subscription.user));
      }));
    }
  }));

  bot.action(/^recover:(\d{1,10}):(\d{1,10})$/, (ctx) =>
    sendKeyboardAction(ctx, () => restore(ctx, Number(ctx.match[1]), Number(ctx.match[2]))),
  );
  bot.action(/^keep:(\d{1,10}):(\d{1,10})$/, (ctx) => sendKeyboardAction(ctx, async () => {
    const user = await ensureUser(ctx);
    const mapping = await prisma.calendarEvent.findFirst({ where: {
      id: Number(ctx.match[2]), subscriptionId: Number(ctx.match[1]), deleted: true, subscription: { userId: user.id },
    } });
    const language = normalizeLanguage(user.language);
    if (!mapping) return ctx.reply(translate(language, "actionExpired"), menu(user));
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
    return ctx.reply(translate(language, "keptDeleted"), menu(user));
  }));

  bot.on("text", async (ctx, next) => {
    const id = ctx.from.id;
    const flow = flows.get(id);
    if (!flow || ctx.message.text.startsWith("/")) return next();
    const user = await ensureUser(ctx);
    const language = normalizeLanguage(user.language);
    const input = ctx.message.text.trim();
    if (flow.type === "search") {
      if (input.length < 2 || input.length > 150) return ctx.reply(translate(language, "searchInvalid"), backButton(language, "ui:profiles"));
      const search = setFlow(id, { type: "search" });
      try {
        const people = await modeus.searchPeople(input);
        if (flows.get(id) !== search) return;
        if (!people.length) return ctx.reply(translate(language, "noMatches"), backButton(language, "ui:profiles"));
        const options = people.map((person) => ({ id: person.id, name: Array.from(person.name + person.detail).slice(0, 191).join("") }));
        const choices = setFlow(id, { type: "choices", people: options });
        const rows = options.map((person, index) => [Markup.button.callback(label(person.name), "choose:" + choices.nonce + ":" + index)]);
        return ctx.reply(translate(language, "chooseProfile"), Markup.inlineKeyboard([...rows, [button(language, "back", "ui:add-profile")]]));
      } catch (error) {
        logger.warn({ err: error }, "Modeus people search failed");
        if (flows.get(id) === search) return ctx.reply(translate(language, "error"), backButton(language, "ui:profiles"));
      }
    }
    if (flow.type === "rename") {
      if (!input || input.length > 100) return ctx.reply(translate(language, "nameInvalid"), backButton(language, "profile:" + flow.subscriptionId));
      if (flows.get(id) !== flow) return;
      flows.delete(id);
      runInBackground(ctx, user, () => withSubscriptionLock(flow.subscriptionId, async () => {
        const subscription = await prisma.subscription.findFirst({ where: { id: flow.subscriptionId, userId: user.id }, include: { user: true } });
        if (!subscription) return ctx.reply(translate(language, "actionExpired"), menu(user));
        const { calendarId, user: { googleToken } } = subscription;
        if (calendarId && googleToken) {
          const calendar = calendarApi(googleToken);
          const { data } = await withRetry(() => calendar.calendarList.get({ calendarId }));
          if (data.primary || data.accessRole !== "owner") throw new Error("Cannot rename this calendar");
          await withRetry(() => calendar.calendars.patch({ calendarId, requestBody: { summary: input } }));
        }
        await prisma.subscription.update({ where: { id: subscription.id }, data: { calendarName: input } });
        const message = calendarId && googleToken ? "calendarRenamed" : "calendarNameSaved";
        return ctx.reply(translate(language, message, { name: input }), backButton(language, "profile:" + subscription.id));
      }));
    }
  });
}
