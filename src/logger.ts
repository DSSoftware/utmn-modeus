import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  serializers: {
    // HTTP client errors retain request bodies and authorization headers.
    err(error: unknown) {
      if (!error || typeof error !== "object") return { name: "Error" };
      const failure = error as { name?: string; code?: string | number; response?: { status?: number }; stack?: string };
      const frames = failure.stack?.split("\n").filter((line) => /^\s+at /.test(line)).slice(0, 5);
      return { name: failure.name, code: failure.code, status: failure.response?.status, frames };
    },
  },
});
