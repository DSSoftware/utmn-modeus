import { createHash } from "node:crypto";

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
