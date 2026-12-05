import { createHash } from "node:crypto";

export const modeusTimeZone = "Asia/Yekaterinburg";
const modeusUtcOffset = "+05:00";

export function parseModeusTime(value: string): Date {
  // The schedule endpoint is queried in Tyumen time. Bare timestamps are local to Tyumen.
  const timestamp = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/i.exec(value);
  if (!timestamp) return new Date(NaN);
  return new Date(`${timestamp[1]}T${timestamp[2]}${timestamp[3] ?? modeusUtcOffset}`);
}

export interface NormalizedModeusEvent {
  id: string;
  name: string;
  courseName: string;
  typeId: string;
  startsAt: Date;
  endsAt: Date;
  roomName: string;
  teachers: string[];
  attendeeIds: string[];
  contentHash: string;
}

export function normalizeModeusEvent(event: Omit<NormalizedModeusEvent, "contentHash">): NormalizedModeusEvent {
  const stableEvent = {
    ...event,
    teachers: [...event.teachers].sort(),
    attendeeIds: [...event.attendeeIds].sort(),
  };
  return {
    ...stableEvent,
    contentHash: createHash("sha256").update(JSON.stringify(stableEvent)).digest("hex"),
  };
}
