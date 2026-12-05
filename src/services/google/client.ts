import { google, type calendar_v3 } from "googleapis";
import { createHmac, randomBytes } from "node:crypto";
import { config } from "../../config.js";
import { prisma } from "../../db.js";
import { translate, type Language } from "../../i18n/index.js";
import { modeusTimeZone } from "../modeus/mapper.js";

export const googleCalendarScope = "https://www.googleapis.com/auth/calendar.app.created";
export const calendarTimeZone = modeusTimeZone;

export function createOAuthClient(refreshToken?: string) {
  const client = new google.auth.OAuth2({
    clientId: config.GOOGLE_CLIENT_ID,
    clientSecret: config.GOOGLE_CLIENT_SECRET,
    redirectUri: config.GOOGLE_REDIRECT_URI,
    forceRefreshOnFailure: Boolean(refreshToken),
  });
  if (refreshToken) client.setCredentials({ refresh_token: refreshToken });
  return client;
}

export function calendarApi(refreshToken: string) {
  return google.calendar({ version: "v3", auth: createOAuthClient(refreshToken), timeout: 30_000 });
}

export async function getSubscriptionCalendar(calendar: ReturnType<typeof calendarApi>, calendarId: string) {
  if (calendarId.toLowerCase() === "primary") throw new Error("A subscription must use a secondary calendar");
  // The ID comes from calendars.insert. Request that resource directly, since the user's calendar list can reject the app-created grant.
  const { data } = await withRetry(() => calendar.calendars.get({ calendarId }));
  if (data.id !== calendarId) throw new Error("Google returned a different calendar than the subscription requested");
  return data;
}

export async function createAuthorizationUrl(userId: number): Promise<string> {
  const state = randomBytes(32).toString("base64url");
  await prisma.$transaction(async (transaction) => {
    const now = new Date();
    await transaction.oAuthState.deleteMany({ where: { OR: [{ expiresAt: { lte: now } }, { userId }] } });
    await transaction.oAuthState.create({
      data: { state: oauthStateKey(state), userId, expiresAt: new Date(now.getTime() + 15 * 60_000) },
    });
  });
  return createOAuthClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [googleCalendarScope],
    include_granted_scopes: false,
    state,
  });
}

export function oauthStateKey(state: string): string {
  return createHmac("sha256", config.OAUTH_STATE_SECRET).update(state).digest("hex");
}

const eventColors = new Map([
  ["LECT", "10"],
  ["CONS", "2"],
  ["MID_CHECK", "4"],
  ["CUR_CHECK", "4"],
  ["EVENT_OTHER", "8"],
]);

export function newEventColor(typeId: string): string {
  return eventColors.get(typeId) ?? "1";
}

export function eventSummary(event: { name: string; courseName: string; typeId: string }): string {
  const number = event.name.match(/\b\d+\.\d+\b/)?.[0];
  const namedType = event.name.match(/(?<![\p{L}\p{N}])(лекция|lecture|семинар|seminar)(?![\p{L}\p{N}])/iu)?.[0]?.toLowerCase();
  const label = event.typeId === "LECT" ? "L"
    : event.typeId === "SEMR" ? "S"
    : namedType === "лекция" || namedType === "lecture" ? "L"
    : namedType === "семинар" || namedType === "seminar" ? "S" : "";
  const title = number && label ? `${number}${label}` : event.name;
  return [title, event.courseName].filter(Boolean).join(" / ");
}

export function eventBody(event: {
  id: string;
  name: string;
  courseName: string;
  typeId: string;
  startsAt: Date;
  endsAt: Date;
  roomName: string;
  teachers: string[];
  attendeeCount: number;
}, language: Language = "ru"): calendar_v3.Schema$Event {
  const description = [
    `${translate(language, "course")}: ${event.courseName}`,
    event.name,
    `${translate(language, "participants")}: ${Math.max(0, event.attendeeCount - event.teachers.length)}`,
    "",
    `${translate(language, "teachers")}:`,
    event.teachers.join("\n") || translate(language, "notSpecified"),
  ].join("\n");

  return {
    summary: eventSummary(event),
    description,
    start: { dateTime: event.startsAt.toISOString(), timeZone: calendarTimeZone },
    end: { dateTime: event.endsAt.toISOString(), timeZone: calendarTimeZone },
    location: event.roomName,
    extendedProperties: { private: { modeusManaged: "true", modeusEventId: event.id } },
  };
}

export async function withRetry<T>(operation: () => Promise<T>, attempts = 5): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const failure = error as { code?: number | string; response?: { status?: number; data?: { error?: { errors?: Array<{ reason?: string }> } } } };
      const status = Number(failure.response?.status ?? failure.code);
      const quota = status === 403 && failure.response?.data?.error?.errors?.some(({ reason }) => reason === "rateLimitExceeded" || reason === "userRateLimitExceeded");
      const network = ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(String(failure.code));
      if (!quota && !network && status !== 429 && !(status >= 500 && status < 600)) throw error;
      if (attempt + 1 < attempts) {
        const backoff = Math.min(30_000, 500 * 2 ** attempt) + Math.random() * 300;
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }
  }
  throw lastError;
}

export function statusOf(error: unknown): number {
  const failure = error as { code?: string | number; response?: { status?: number } } | undefined;
  return Number(failure?.response?.status ?? failure?.code ?? 0);
}

export function googleFailureDetails(error: unknown) {
  const failure = error as {
    config?: { url?: string | URL; method?: string };
    response?: {
      config?: { url?: string | URL; method?: string };
      data?: { error?: string | { errors?: Array<{ reason?: string }>; details?: Array<{ reason?: string }> } };
    };
  } | undefined;
  const request = failure?.response?.config ?? failure?.config;
  if (!request?.url || !URL.canParse(request.url)) return;
  const url = new URL(request.url);

  let route: string | undefined;
  if (url.origin === "https://oauth2.googleapis.com" && url.pathname === "/token") {
    route = "OAuth token exchange";
  } else if (url.origin === "https://www.googleapis.com" || url.origin === "https://calendar.googleapis.com") {
    const calendarList = /^\/calendar\/v3\/users\/me\/calendarList(\/[^/]+)?\/?$/.exec(url.pathname);
    const calendar = /^\/calendar\/v3\/calendars(?:\/[^/]+(?:\/(events)(\/[^/]+)?)?)?\/?$/.exec(url.pathname);
    if (calendarList) {
      route = calendarList[1] ? "calendarList item" : "calendarList";
    } else if (calendar) {
      route = calendar[2] ? "calendar event" : calendar[1] ? "calendar events" : "calendar";
    }
  }
  if (!route) return;

  const method = request.method?.toUpperCase();
  const providerError = failure?.response?.data?.error;
  const reason = typeof providerError === "string" ? providerError
    : providerError?.details?.[0]?.reason ?? providerError?.errors?.[0]?.reason;
  return {
    googleOperation: method && /^(GET|POST|PUT|PATCH|DELETE)$/.test(method) ? `${method} ${route}` : route,
    googleReason: reason && /^[a-z][a-z0-9_]{0,63}$/i.test(reason) ? reason : undefined,
  };
}

export function isGoogleAuthorizationError(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.some(isGoogleAuthorizationError);
  const details = googleFailureDetails(error);
  return Boolean(details && (details.googleReason === "invalid_grant"
    || (statusOf(error) === 401 && !details.googleOperation.endsWith("OAuth token exchange"))));
}
