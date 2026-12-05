import axios from "axios";
import pLimit from "p-limit";
import { prisma } from "../../db.js";
import { logger } from "../../logger.js";
import { ModeusAuth } from "./auth.js";
import { withModeusRetry } from "./http.js";
import { normalizeModeusEvent, parseModeusTime } from "./mapper.js";

const api = "https://utmn.modeus.org/schedule-calendar-v2/api";
const tz = "Asia/Tyumen";
const refreshLimit = pLimit(1);
const schedulePageSize = 1000;

export interface ModeusEvent {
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

interface HalEvent {
  id: string;
  name: string;
  typeId: string;
  startsAt: string;
  endsAt: string;
  _links?: Record<string, { href?: string }>;
}

type ParsedHalEvent = Omit<HalEvent, "startsAt" | "endsAt"> & { startsAt: Date; endsAt: Date };

interface HalSearchResult {
  _links?: { next?: { href?: string } };
  page?: { number?: number; size?: number; totalElements?: number; totalPages?: number };
  _embedded?: {
    events?: HalEvent[];
    "event-locations"?: Array<{
      customLocation?: string;
      _links?: Record<string, { href?: string }>;
    }>;
    "event-rooms"?: Array<{ id: string; _links?: Record<string, { href?: string }> }>;
    rooms?: Array<{ id: string; nameShort?: string }>;
    "cycle-realizations"?: Array<{ id: string; courseUnitRealizationNameShort?: string }>;
  };
}

export class ModeusClient {
  constructor(private readonly auth = new ModeusAuth()) {}

  private async request<T>(operation: string, method: "GET" | "POST", url: string, data?: unknown): Promise<T> {
    const send = (token: string) => withModeusRetry(operation, () => axios.request<T>({
      method,
      url,
      data,
      timeout: 30_000,
      maxRedirects: 0,
      headers: { Authorization: `Bearer ${token}` },
    }));
    const token = await this.auth.getToken();
    try {
      return (await send(token)).data;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 401) {
        return (await send(await this.auth.getToken(token))).data;
      }
      throw error;
    }
  }

  async searchPeople(fullName: string): Promise<Array<{ id: string; name: string; detail: string }>> {
    const result = await this.request<{ _embedded?: { persons?: Array<{ id: string; fullName: string }>; students?: Array<{ personId: string; flowCode?: string; specialtyCode?: string }> } }>(
      "people search", "POST", `${api}/people/persons/search`, { fullName, page: 0, size: 5, sort: "+fullName" },
    );
    if (!result || typeof result !== "object") throw new Error("Modeus people response is invalid");
    const students = result._embedded?.students ?? [];
    return (result._embedded?.persons ?? []).map((person) => {
      const student = students.find((candidate) => candidate.personId === person.id);
      const detail = student ? ` (${student.flowCode?.slice(0, 4) ?? ""} | ${student.specialtyCode ?? ""})` : "";
      return { id: person.id, name: person.fullName, detail };
    });
  }

  async fetchAndStoreSchedule(attendeeIds: string[], start: Date, end: Date): Promise<number> {
    if (!attendeeIds.length) return 0;
    return refreshLimit(() => this.refreshSchedule(attendeeIds, start, end));
  }

  private async refreshSchedule(attendeeIds: string[], start: Date, end: Date): Promise<number> {
    const eventsById = new Map<string, ParsedHalEvent>();
    const locationByEventId = new Map<string, string>();
    const courseByEventId = new Map<string, string>();
    for (let i = 0; i < attendeeIds.length; i += 25) {
      const body = { attendeePersonId: attendeeIds.slice(i, i + 25), size: schedulePageSize, timeMin: start.toISOString(), timeMax: end.toISOString() };
      let url: string | undefined = `${api}/calendar/events/search?tz=${tz}&page=0`;
      const visited = new Set<string>();
      const batchIds = new Set<string>();
      let pageNumber = 0;
      let batchEvents = 0;
      let totalElements: number | undefined;
      let totalPages: number | undefined;
      let pageSize: number | undefined;
      while (url) {
        if (visited.has(url)) throw new Error("Modeus pagination link cycle detected");
        visited.add(url);
        const result: HalSearchResult = await this.request<HalSearchResult>("schedule search", "POST", url, { ...body, page: pageNumber });
        if (!result || typeof result !== "object") throw new Error("Modeus response is invalid");
        const embedded = result._embedded ?? {};
        const events = embedded.events ?? (result.page?.totalElements === 0 ? [] : undefined);
        if (!Array.isArray(events)) throw new Error("Modeus response has no valid events page");
        const page = result.page;
        if (page !== undefined && (!page || typeof page !== "object")) throw new Error("Modeus page metadata is invalid");
        for (const value of [page?.number, page?.size, page?.totalElements, page?.totalPages]) {
          if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error("Modeus pagination values are invalid");
        }
        if (page?.number !== undefined && page.number !== pageNumber) throw new Error("Modeus response has an invalid page number");
        if (page?.size !== undefined && (page.size === 0 || page.size < events.length)) throw new Error("Modeus response has an invalid page size");
        if (page?.totalElements !== undefined) {
          if (totalElements !== undefined && totalElements !== page.totalElements) throw new Error("Modeus event total changed during pagination");
          totalElements = page.totalElements;
        }
        if (page?.totalPages !== undefined) {
          if (totalPages !== undefined && totalPages !== page.totalPages) throw new Error("Modeus page total changed during pagination");
          totalPages = page.totalPages;
        }
        if (page?.size !== undefined) {
          if (pageSize !== undefined && pageSize !== page.size) throw new Error("Modeus page size changed during pagination");
          pageSize = page.size;
        }
        if (totalElements !== undefined && totalPages !== undefined && pageSize !== undefined && Math.ceil(totalElements / pageSize) !== totalPages) {
          throw new Error("Modeus pagination totals are inconsistent");
        }
        const next = result._links?.next?.href;
        if (result._links?.next !== undefined && (typeof next !== "string" || !next)) throw new Error("Modeus next link is invalid");
        batchEvents += events.length;
        if (totalElements !== undefined && batchEvents > totalElements) throw new Error("Modeus pagination metadata is invalid");
        if (totalPages !== undefined && (totalPages === 0 ? events.length > 0 || pageNumber > 0 : pageNumber >= totalPages)) throw new Error("Modeus page exceeds the reported total");
        const hasMore = (totalElements !== undefined && batchEvents < totalElements) || (totalPages !== undefined && pageNumber + 1 < totalPages);
        if ((next || hasMore) && events.length === 0) throw new Error("Modeus pagination made no progress");
        if (next && ((totalElements !== undefined && batchEvents === totalElements) || (totalPages !== undefined && pageNumber + 1 >= totalPages))) throw new Error("Modeus next link contradicts pagination metadata");
        if (!next && !hasMore && totalElements === undefined && totalPages === undefined && events.length >= (pageSize ?? schedulePageSize)) throw new Error("Modeus response is an incomplete page");
        if (hasMore && events.length !== (pageSize ?? schedulePageSize) && !next) throw new Error("Modeus response has an incomplete non-final page");
        const locations = embedded["event-locations"] ?? [];
        const linkedLocations = new Map(locations.filter((location) => location._links?.event?.href)
          .map((location) => [stripHref(location._links?.event?.href), location]));
        const useLocationOrder = linkedLocations.size === 0 && locations.length === events.length;
        const eventRooms = new Map((embedded["event-rooms"] ?? []).map((item) => [item.id, item]));
        const rooms = new Map((embedded.rooms ?? []).map((item) => [item.id, item]));
        const courses = new Map((embedded["cycle-realizations"] ?? []).map((item) => [item.id, item]));
        for (const [index, event] of events.entries()) {
          if (!event || typeof event.id !== "string" || !event.id || batchIds.has(event.id)
            || typeof event.name !== "string" || typeof event.typeId !== "string"
            || typeof event.startsAt !== "string" || typeof event.endsAt !== "string") throw new Error("Modeus response has duplicate or invalid events");
          const startsAt = parseModeusTime(event.startsAt);
          const endsAt = parseModeusTime(event.endsAt);
          if (!(endsAt > startsAt)) throw new Error("Modeus response has invalid event times");
          batchIds.add(event.id);
          eventsById.set(event.id, { ...event, startsAt, endsAt });
          const eventLocation = linkedLocations.get(event.id) ?? (useLocationOrder ? locations[index] : undefined);
          const eventRoomId = stripHref(eventLocation?._links?.["event-rooms"]?.href);
          const roomId = stripHref(eventRooms.get(eventRoomId)?._links?.room?.href);
          locationByEventId.set(event.id, eventLocation?.customLocation || rooms.get(roomId)?.nameShort || "N/A");
          const courseId = stripHref(event._links?.["cycle-realization"]?.href);
          courseByEventId.set(event.id, courses.get(courseId)?.courseUnitRealizationNameShort ?? "");
        }
        if (next) {
          const nextUrl: URL = new URL(next, url);
          const endpoint = new URL(`${api}/calendar/events/search`);
          if (nextUrl.origin !== endpoint.origin || nextUrl.pathname !== endpoint.pathname || nextUrl.username || nextUrl.password || nextUrl.hash) throw new Error("Modeus next link is outside the schedule endpoint");
          if (nextUrl.searchParams.has("page") && nextUrl.searchParams.get("page") !== String(pageNumber + 1)) throw new Error("Modeus next link has an invalid page number");
          nextUrl.searchParams.set("tz", tz);
          url = nextUrl.href;
        } else if (hasMore) {
          const nextUrl: URL = new URL(url);
          nextUrl.searchParams.set("page", String(pageNumber + 1));
          url = nextUrl.href;
        } else {
          url = undefined;
        }
        if (pageNumber >= 10000) throw new Error("Modeus pagination exceeded its safety limit");
        pageNumber += 1;
      }
    }

    const attendeeLimit = pLimit({ concurrency: 3, rejectOnClear: true });
    const detailRequests = [...eventsById.values()].map((event) => attendeeLimit(() => this.resolveEvent(
      event,
      locationByEventId.get(event.id) ?? "N/A",
      courseByEventId.get(event.id) ?? "",
    )));
    const resolved = await Promise.all(detailRequests).catch(async (error: unknown) => {
      attendeeLimit.clearQueue();
      await Promise.allSettled(detailRequests);
      throw error;
    });
    const seen = new Set(resolved.map((event) => event.id));
    const queried = new Set(attendeeIds);
    // Apply the complete response atomically. A partial refresh cannot remove other profiles' events.
    const previouslyActive = await prisma.modeusEvent.findMany({
      where: {
        active: true,
        startsAt: { gte: start, lt: end },
        OR: attendeeIds.map((attendeeId) => ({ attendeeIds: { array_contains: attendeeId } })),
      },
      select: { id: true, attendeeIds: true },
    });
    const missing = previouslyActive.filter((event) => !seen.has(event.id));
    await prisma.$transaction([
      ...resolved.map((event) => prisma.modeusEvent.upsert({
        where: { id: event.id },
        create: { ...event, active: true },
        update: { ...event, active: true },
      })),
      ...missing.map((event) => {
        const remaining = Array.isArray(event.attendeeIds)
          ? event.attendeeIds.filter((id) => typeof id === "string" && !queried.has(id))
          : [];
        return prisma.modeusEvent.update({
          where: { id: event.id },
          data: { attendeeIds: remaining, active: remaining.length > 0 },
        });
      }),
    ]);

    if (resolved.length) logger.info({ events: resolved.length, profiles: attendeeIds.length }, "Modeus schedule updated");
    return resolved.length;
  }

  private async resolveEvent(event: ParsedHalEvent, roomName: string, courseName: string): Promise<ModeusEvent> {
    const attendees = await this.request<Array<{ personId: string; fullName: string; roleId: string }>>(
      "event attendees", "GET", `${api}/calendar/events/${encodeURIComponent(event.id)}/attendees`,
    );
    if (!Array.isArray(attendees) || attendees.some((attendee) => typeof attendee?.personId !== "string"
      || !attendee.personId || typeof attendee.fullName !== "string" || typeof attendee.roleId !== "string")) {
      throw new Error("Modeus returned an invalid attendee list");
    }
    const attendeeIds = [...new Set(attendees.map((attendee) => attendee.personId))];
    const teachers = attendees.filter((attendee) => attendee.roleId !== "STUDENT").map((attendee) => attendee.fullName);
    return normalizeModeusEvent({
      id: event.id,
      name: event.name,
      courseName,
      typeId: event.typeId,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      roomName,
      teachers,
      attendeeIds,
    });
  }
}

function stripHref(href?: string): string {
  return href?.split("/").filter(Boolean).at(-1) ?? "";
}

export function getTermWindow(now = new Date()): { start: Date; end: Date } {
  const day = 86_400_000;
  const offset = 5 * 3_600_000;
  const local = new Date(now.getTime() + offset);
  const monday = Math.floor(local.getTime() / day) - (local.getUTCDay() + 6) % 7;
  const start = new Date(monday * day - offset);
  const end = new Date(start.getTime() + 56 * day);
  return { start, end };
}
