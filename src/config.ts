import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.url({ protocol: /^mysql$/ }),
  TELEGRAM_TOKEN: z.string().min(1),
  UTMN_LOGIN: z.string().min(1),
  UTMN_PASSWORD: z.string().min(1),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_REDIRECT_URI: z.url({ protocol: /^https?$/ }).refine((value) => {
    const url = new URL(value);
    return url.pathname === "/oauth/google/callback" && !url.search && !url.hash
      && (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  }, "Use the app's /oauth/google/callback URL"),
  OAUTH_STATE_SECRET: z.string().min(32),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MODEUS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(1800),
  SYNC_INTERVAL_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
});

export const config = envSchema.parse(process.env);
