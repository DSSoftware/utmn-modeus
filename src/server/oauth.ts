import Fastify from "fastify";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { createOAuthClient, oauthStateKey } from "../services/google/client.js";
import { refreshAndSync } from "../jobs/scheduler.js";
import type { Telegraf } from "telegraf";
import { translate, normalizeLanguage, type Language, type TranslationKey } from "../i18n/index.js";
import { mainMenu } from "../bot/keyboards.js";

function resultPage(language: Language, message: TranslationKey) {
  return `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Modeus · Google Calendar</title><main><h1>${translate(language, message)}</h1><p>${translate(language, "googleReturn")}</p></main></html>`;
}

export function createOAuthServer(bot: Telegraf) {
  const server = Fastify({ logger: false, exposeHeadRoutes: false });
  server.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/oauth/google/callback", async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer").type("text/html; charset=utf-8");
      const { state, code, error: authorizationError } = request.query;
      if (typeof state !== "string" || !/^[\w-]{43}$/.test(state)) {
        return reply.code(400).send(resultPage("ru", "googleExpired"));
      }

      const key = oauthStateKey(state);
      const authState = await prisma.oAuthState.findUnique({ where: { state: key }, include: { user: true } });
      const language = normalizeLanguage(authState?.user.language);
      if (!authState || authState.user.googleToken) return reply.code(400).send(resultPage(language, "googleExpired"));
      const now = new Date();
      const claim = await prisma.oAuthState.updateMany({
        where: { state: key, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      if (!claim.count) return reply.code(400).send(resultPage(language, "googleExpired"));
      if (authorizationError) return reply.code(400).send(resultPage(language, "googleCancelled"));
      if (typeof code !== "string" || !code) return reply.code(400).send(resultPage(language, "googleError"));

      try {
        const { tokens } = await createOAuthClient().getToken(code);
        if (!tokens.refresh_token) throw new Error("Missing Google refresh token");
        const linked = await prisma.user.updateMany({
          where: { id: authState.userId, googleToken: null, oauthStates: { some: { state: key } } },
          data: { googleToken: tokens.refresh_token },
        });
        if (!linked.count) return reply.code(400).send(resultPage(language, "googleExpired"));
      } catch (error) {
        logger.error({ err: error, userId: authState.userId }, "Google OAuth callback failed");
        return reply.code(502).send(resultPage(language, "googleError"));
      }

      void Promise.allSettled([
        bot.telegram.sendMessage(authState.user.telegramId, translate(language, "googleLinked"), mainMenu(language, true)),
        refreshAndSync(bot, { userId: authState.userId }),
      ]).then(async ([notification, sync]) => {
        if (notification?.status === "rejected") logger.warn({ err: notification.reason }, "Google connection notification failed");
        if (sync?.status === "rejected") {
          logger.error({ err: sync.reason }, "Initial calendar sync failed");
          await bot.telegram.sendMessage(authState.user.telegramId, translate(language, "syncFailed"), mainMenu(language, true));
        }
      }).catch((error: unknown) => logger.warn({ err: error }, "Google sync notification failed"));
      return reply.send(resultPage(language, "googleLinked"));
    },
  );
  return server;
}

export async function startOAuthServer(bot: Telegraf) {
  const server = createOAuthServer(bot);
  await server.listen({ host: "0.0.0.0", port: config.PORT });
  logger.info({ port: config.PORT }, "OAuth callback server listening");
  return server;
}
