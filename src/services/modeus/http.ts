import { setTimeout as delay } from "node:timers/promises";
import axios from "axios";
import { logger } from "../../logger.js";

const retryableStatuses = new Set([429, 502, 503, 504]);
const retryableCodes = new Set(["ECONNABORTED", "ECONNRESET", "EAI_AGAIN", "ETIMEDOUT"]);
const maxAttempts = 3;
const maxRetryDelayMs = 30_000;

export async function withModeusRetry<T>(operation: string, send: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (!axios.isAxiosError(error)) throw error;
      const status = error.response?.status;
      const retryable = status === undefined ? retryableCodes.has(error.code ?? "") : retryableStatuses.has(status);
      const url = error.config?.url;
      const host = url && URL.canParse(url) ? new URL(url).hostname : undefined;
      const request = { operation, host, status, code: error.code, attempt };
      const retryAfter = retryAfterMs(error.response?.headers["retry-after"]);
      if (!retryable || attempt >= maxAttempts || retryAfter > maxRetryDelayMs) {
        // The schedule client handles an expired token separately.
        if (status !== 401 || operation === "sign-in") logger.warn(request, "Modeus request failed");
        throw error;
      }

      const backoff = 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
      const delayMs = Math.max(backoff, retryAfter);
      logger.warn({ ...request, delayMs }, "Retrying Modeus request");
      await delay(delayMs);
    }
  }
}

function retryAfterMs(value: unknown): number {
  if (typeof value !== "string" && typeof value !== "number") return 0;
  const header = String(value).trim();
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}
