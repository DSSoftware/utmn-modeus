import Fastify from "fastify";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { createOAuthClient, googleCalendarScope, googleFailureDetails, isGoogleAuthorizationError, oauthStateKey } from "../services/google/client.js";
import { refreshAndSync } from "../jobs/scheduler.js";
import type { Telegraf } from "telegraf";
import { translate, normalizeLanguage } from "../i18n/index.js";
import { mainMenu } from "../bot/keyboards.js";
import { resultPage } from "./oauth-page.js";

export function createOAuthServer(bot: Telegraf) {
  const server = Fastify({ logger: false, exposeHeadRoutes: false });
  server.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/oauth/google/callback", async (request, reply) => {
      reply.header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        .type("text/html; charset=utf-8");
      const { state, code, error: authorizationError } = request.query;
      const username = bot.botInfo?.username;
      if (typeof state !== "string" || !/^[\w-]{43}$/.test(state)) {
        return reply.code(400).send(resultPage("ru", "googleExpired", username));
      }

      const key = oauthStateKey(state);
      const authState = await prisma.oAuthState.findUnique({ where: { state: key }, include: { user: true } });
      const language = normalizeLanguage(authState?.user.language);
      if (!authState || authState.user.googleToken) return reply.code(400).send(resultPage(language, "googleExpired", username));
      const now = new Date();
      const claim = await prisma.oAuthState.updateMany({
        where: { state: key, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      if (!claim.count) return reply.code(400).send(resultPage(language, "googleExpired", username));
      if (authorizationError) return reply.code(400).send(resultPage(language, "googleCancelled", username));
      if (typeof code !== "string" || !code) return reply.code(400).send(resultPage(language, "googleError", username));

      try {
        const { tokens } = await createOAuthClient().getToken(code);
        if (!tokens.refresh_token) throw new Error("Missing Google refresh token");
        if (tokens.scope?.trim() !== googleCalendarScope) throw new Error("Google did not grant exactly the app-created Calendar scope");
        const linked = await prisma.user.updateMany({
          where: { id: authState.userId, googleToken: null, oauthStates: { some: { state: key } } },
          data: { googleToken: tokens.refresh_token },
        });
        if (!linked.count) return reply.code(400).send(resultPage(language, "googleExpired", username));
      } catch (error) {
        logger.error({ err: error, userId: authState.userId, ...googleFailureDetails(error) }, "Google OAuth callback failed");
        return reply.code(502).send(resultPage(language, "googleError", username));
      }

      void Promise.allSettled([
        bot.telegram.sendMessage(authState.user.telegramId, "✅ " + translate(language, "googleLinked"), mainMenu(language)),
        refreshAndSync(bot, { userId: authState.userId }),
      ]).then(async ([notification, sync]) => {
        if (notification?.status === "rejected") logger.warn({ err: notification.reason }, "Google connection notification failed");
        if (sync?.status === "rejected") {
          logger.error({ err: sync.reason }, "Initial calendar sync failed");
          const message = isGoogleAuthorizationError(sync.reason) ? "googleAccessRejected" : "syncFailed";
          await bot.telegram.sendMessage(authState.user.telegramId, translate(language, message), mainMenu(language));
        }
      }).catch((error: unknown) => logger.warn({ err: error }, "Google sync notification failed"));
      return reply.send(resultPage(language, "googleLinked", username));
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
