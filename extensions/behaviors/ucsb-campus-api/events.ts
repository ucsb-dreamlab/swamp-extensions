/**
 * Queries the UCSB Events API (Localist-backed) for campus events by date
 * range, pagination, and filters using a vault-backed `ucsb-api-key` header.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  type BehaviorContext,
  isRecord,
  normalizeBaseUrl,
  ucsbApiGet,
} from "./ucsb_client.ts";

const DEFAULT_BASE_URL = "https://api.ucsb.edu/academics/events/v1";
const MAX_PAGE_SIZE = 100;
const DATE_ISO_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const GlobalArgsSchema = z.object({
  apiKey: z.string().min(1).meta({ sensitive: true }).describe(
    "UCSB API key sent in the ucsb-api-key header " +
      "(wire from a vault with ${{ vault.get(default, UCSB_API_KEY) }}).",
  ),
  baseUrl: z.string().url().refine(
    (value) => value.startsWith("https://"),
    { message: "baseUrl must use https:// to protect the ucsb-api-key header" },
  ).default(DEFAULT_BASE_URL).describe(
    "Base URL for the UCSB Events API " +
      "(defaults to https://api.ucsb.edu/academics/events/v1).",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const EventGroupSchema = z.object({
  id: z.number().int().nullable(),
  name: z.string().nullable(),
});

const EventInstanceSchema = z.object({
  id: z.number().int().nullable(),
  eventId: z.number().int().nullable(),
  start: z.string().nullable(),
  end: z.string().nullable(),
  allDay: z.boolean().nullable(),
  numAttending: z.number().int().nullable(),
  ranking: z.number().nullable(),
});

const EventRecordSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  url: z.string().nullable(),
  localistUrl: z.string().nullable(),
  localistIcsUrl: z.string().nullable(),
  firstDate: z.string().nullable(),
  lastDate: z.string().nullable(),
  location: z.string().nullable(),
  locationName: z.string().nullable(),
  roomNumber: z.string().nullable(),
  address: z.string().nullable(),
  status: z.string().nullable(),
  experience: z.string().nullable(),
  free: z.boolean().nullable(),
  featured: z.boolean().nullable(),
  sponsored: z.boolean().nullable(),
  recurring: z.boolean().nullable(),
  private: z.boolean().nullable(),
  verified: z.boolean().nullable(),
  hasRegister: z.boolean().nullable(),
  ticketUrl: z.string().nullable(),
  ticketCost: z.string().nullable(),
  descriptionText: z.string().nullable(),
  keywords: z.array(z.string()),
  tags: z.array(z.string()),
  groups: z.array(EventGroupSchema),
  departments: z.array(EventGroupSchema),
  eventInstances: z.array(EventInstanceSchema),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

type EventRecord = z.infer<typeof EventRecordSchema>;

const EventListResourceSchema = z.object({
  startFilter: z.string().nullable(),
  endFilter: z.string().nullable(),
  daysFilter: z.number().int().nullable(),
  dateFirst: z.string().nullable(),
  dateLast: z.string().nullable(),
  page: z.number().int(),
  pp: z.number().int(),
  pagesFetched: z.number().int(),
  totalPages: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  events: z.array(EventRecordSchema),
  fetchedAt: z.string(),
});

const ListEventsArgsSchema = z.object({
  start: z.string().regex(
    DATE_ISO_REGEX,
    "start must be in YYYY-MM-DD format (e.g. 2027-01-04)",
  ).optional().describe(
    "Inclusive start date in YYYY-MM-DD format (defaults to today on API).",
  ),
  end: z.string().regex(
    DATE_ISO_REGEX,
    "end must be in YYYY-MM-DD format (e.g. 2027-03-20)",
  ).optional().describe(
    "Exclusive end date in YYYY-MM-DD format (cannot be combined with days).",
  ),
  days: z.number().int().min(1).max(370).optional().describe(
    "Number of days after start to include (1-370; cannot combine with end).",
  ),
  page: z.number().int().min(1).default(1).describe(
    "Starting page number (1-indexed).",
  ),
  pp: z.number().int().min(1).max(MAX_PAGE_SIZE).default(MAX_PAGE_SIZE)
    .describe("Events per page (1-100, default 100)."),
  fetchAll: z.boolean().default(false).describe(
    "Automatically paginate starting at page up to maxPages.",
  ),
  maxPages: z.number().int().min(1).max(100).default(20).describe(
    "Maximum pages to fetch when fetchAll is true (default 20).",
  ),
  distinct: z.boolean().optional().describe(
    "Return only the first matching instance of each event.",
  ),
  sort: z.enum(["date", "name", "ranking", "distance", "created", "updated"])
    .optional().describe("Result ordering (default: date)."),
  direction: z.enum(["asc", "desc"]).optional().describe(
    "Sort direction (asc or desc).",
  ),
  featured: z.boolean().optional().describe(
    "When true, return only featured events.",
  ),
  sponsored: z.boolean().optional().describe(
    "When true, return only sponsored events.",
  ),
  recurring: z.boolean().optional().describe(
    "Filter by whether events are recurring.",
  ),
  experience: z.enum(["inperson", "virtual", "hybrid"]).optional().describe(
    "Filter by attendance experience (inperson, virtual, hybrid).",
  ),
  venueId: z.number().int().optional().describe(
    "Filter by Localist venue/place ID.",
  ),
  groupId: z.number().int().optional().describe(
    "Filter by Localist group or department group ID.",
  ),
  campusId: z.number().int().optional().describe(
    "Filter by Localist campus/community ID.",
  ),
  typeIds: z.array(z.number().int()).optional().describe(
    "Filter item IDs (passed as repeated type[] parameters).",
  ),
  keywords: z.array(z.string()).optional().describe(
    "Keywords or tags (passed as repeated keyword[] parameters).",
  ),
  match: z.enum(["all", "any", "or"]).optional().describe(
    "Matching behavior for place, group, type, and keyword criteria.",
  ),
}).refine(
  (args) => !(args.end !== undefined && args.days !== undefined),
  { message: "end and days cannot be specified together" },
);

type ListEventsArgs = z.infer<typeof ListEventsArgsSchema>;

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === "string" ? value.trim() : String(value).trim();
  return s === "" ? null : s;
}

function asNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asNullableBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asNullableString(item))
    .filter((item): item is string => item !== null);
}

function sanitizeSegment(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeGroupList(raw: unknown): Array<{
  id: number | null;
  name: string | null;
}> {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (!isRecord(item)) return { id: null, name: null };
    return {
      id: asNullableInt(item.id),
      name: asNullableString(item.name),
    };
  });
}

function normalizeEventInstances(raw: unknown): Array<{
  id: number | null;
  eventId: number | null;
  start: string | null;
  end: string | null;
  allDay: boolean | null;
  numAttending: number | null;
  ranking: number | null;
}> {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const item = isRecord(entry) && isRecord(entry.event_instance)
      ? entry.event_instance
      : entry;
    if (!isRecord(item)) {
      return {
        id: null,
        eventId: null,
        start: null,
        end: null,
        allDay: null,
        numAttending: null,
        ranking: null,
      };
    }
    return {
      id: asNullableInt(item.id),
      eventId: asNullableInt(item.event_id),
      start: asNullableString(item.start),
      end: asNullableString(item.end),
      allDay: asNullableBoolean(item.all_day),
      numAttending: asNullableInt(item.num_attending),
      ranking: asNullableNumber(item.ranking),
    };
  });
}

function normalizeEvent(raw: unknown): EventRecord {
  const obj = isRecord(raw) && isRecord(raw.event) ? raw.event : raw;
  if (!isRecord(obj)) {
    throw new Error("UCSB Events API returned a non-object event entry.");
  }
  const id = asNullableInt(obj.id);
  const title = asNullableString(obj.title);
  if (id === null || title === null) {
    throw new Error(
      "UCSB Events API event entry is missing required 'id' or 'title'.",
    );
  }
  return {
    id,
    title,
    url: asNullableString(obj.url),
    localistUrl: asNullableString(obj.localist_url),
    localistIcsUrl: asNullableString(obj.localist_ics_url),
    firstDate: asNullableString(obj.first_date),
    lastDate: asNullableString(obj.last_date),
    location: asNullableString(obj.location),
    locationName: asNullableString(obj.location_name),
    roomNumber: asNullableString(obj.room_number),
    address: asNullableString(obj.address),
    status: asNullableString(obj.status),
    experience: asNullableString(obj.experience),
    free: asNullableBoolean(obj.free),
    featured: asNullableBoolean(obj.featured),
    sponsored: asNullableBoolean(obj.sponsored),
    recurring: asNullableBoolean(obj.recurring),
    private: asNullableBoolean(obj.private),
    verified: asNullableBoolean(obj.verified),
    hasRegister: asNullableBoolean(obj.has_register),
    ticketUrl: asNullableString(obj.ticket_url),
    ticketCost: asNullableString(obj.ticket_cost),
    descriptionText: asNullableString(obj.description_text),
    keywords: asStringArray(obj.keywords),
    tags: asStringArray(obj.tags),
    groups: normalizeGroupList(obj.groups),
    departments: normalizeGroupList(obj.departments),
    eventInstances: normalizeEventInstances(obj.event_instances),
    createdAt: asNullableString(obj.created_at),
    updatedAt: asNullableString(obj.updated_at),
  };
}

function ucsbEventsGet(
  globalArgs: GlobalArgs,
  params: URLSearchParams,
  signal?: AbortSignal,
): Promise<unknown> {
  const baseUrl = normalizeBaseUrl(globalArgs.baseUrl);
  const url = new URL(baseUrl);
  for (const [key, value] of params.entries()) {
    url.searchParams.append(key, value);
  }

  return ucsbApiGet({
    apiLabel: "UCSB Events API",
    apiKey: globalArgs.apiKey,
    url: url.toString(),
    signal,
  });
}

function buildQueryParams(
  args: ListEventsArgs,
  page: number,
): URLSearchParams {
  const params = new URLSearchParams();
  if (args.start !== undefined) params.set("start", args.start);
  if (args.end !== undefined) params.set("end", args.end);
  if (args.days !== undefined) params.set("days", String(args.days));
  params.set("page", String(page));
  params.set("pp", String(args.pp));
  if (args.distinct !== undefined) {
    params.set("distinct", String(args.distinct));
  }
  if (args.sort !== undefined) params.set("sort", args.sort);
  if (args.direction !== undefined) params.set("direction", args.direction);
  if (args.featured !== undefined) {
    params.set("featured", String(args.featured));
  }
  if (args.sponsored !== undefined) {
    params.set("sponsored", String(args.sponsored));
  }
  if (args.recurring !== undefined) {
    params.set("recurring", String(args.recurring));
  }
  if (args.experience !== undefined) {
    params.set("experience", args.experience);
  }
  if (args.venueId !== undefined) {
    params.set("venue_id", String(args.venueId));
  }
  if (args.groupId !== undefined) {
    params.set("group_id", String(args.groupId));
  }
  if (args.campusId !== undefined) {
    params.set("campus_id", String(args.campusId));
  }
  if (args.typeIds) {
    for (const id of args.typeIds) {
      params.append("type[]", String(id));
    }
  }
  if (args.keywords) {
    for (const kw of args.keywords) {
      if (kw.trim() !== "") params.append("keyword[]", kw);
    }
  }
  if (args.match !== undefined) params.set("match", args.match);
  return params;
}

/** Behavior definition for the UCSB Events API. */
export const behavior = {
  type: "@ucsb-dreamlab/events",
  version: "2026.12.09.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    event_list: {
      description: "Paginated UCSB campus events list",
      schema: EventListResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list_events: {
      description:
        "List UCSB campus events over a date range with optional filters and " +
        "pagination",
      arguments: ListEventsArgsSchema,
      execute: async (
        args: ListEventsArgs,
        context: BehaviorContext<GlobalArgs>,
      ) => {
        context.logger?.info(
          "Listing UCSB events (start={start}, end={end}, days={days}, " +
            "fetchAll={fetchAll})",
          {
            start: args.start ?? "today",
            end: args.end ?? "none",
            days: args.days ?? "none",
            fetchAll: args.fetchAll,
          },
        );

        const collected: EventRecord[] = [];
        let pagesFetched = 0;
        let currentPage = args.page;
        let totalPages = 0;
        let dateFirst: string | null = null;
        let dateLast: string | null = null;
        const limitPages = args.fetchAll ? args.maxPages : 1;

        while (pagesFetched < limitPages) {
          const params = buildQueryParams(args, currentPage);
          const raw = await ucsbEventsGet(
            context.globalArgs,
            params,
            context.signal,
          );

          if (!isRecord(raw) || !Array.isArray(raw.events)) {
            throw new Error(
              "UCSB Events API returned an unexpected response shape.",
            );
          }

          if (isRecord(raw.date)) {
            dateFirst = dateFirst ?? asNullableString(raw.date.first);
            dateLast = dateLast ?? asNullableString(raw.date.last);
          }
          if (isRecord(raw.page)) {
            const reportedTotal = asNullableInt(raw.page.total);
            if (reportedTotal !== null) totalPages = reportedTotal;
          }

          const pageEvents = raw.events.map(normalizeEvent);
          collected.push(...pageEvents);
          pagesFetched += 1;

          if (
            pageEvents.length === 0 ||
            (totalPages > 0 && currentPage >= totalPages) ||
            (totalPages === 0 && pageEvents.length < args.pp)
          ) {
            break;
          }
          currentPage += 1;
        }

        const effectiveTotalPages = totalPages > 0 ? totalPages : pagesFetched;
        const lastFetchedPage = args.page + pagesFetched - 1;
        const truncated = lastFetchedPage < effectiveTotalPages;

        context.logger?.info(
          "Fetched {count} UCSB event(s) across {pages} of {totalPages} " +
            "page(s) (truncated={truncated})",
          {
            count: collected.length,
            pages: pagesFetched,
            totalPages: effectiveTotalPages,
            truncated,
          },
        );

        const nameParts = [
          args.start ? sanitizeSegment(args.start) : "today",
          args.end
            ? `to-${sanitizeSegment(args.end)}`
            : args.days !== undefined
            ? `days-${args.days}`
            : null,
          args.groupId !== undefined ? `group-${args.groupId}` : null,
          args.venueId !== undefined ? `venue-${args.venueId}` : null,
          args.campusId !== undefined ? `campus-${args.campusId}` : null,
          args.experience ? `exp-${sanitizeSegment(args.experience)}` : null,
          args.featured ? "featured" : null,
        ].filter((part): part is string => Boolean(part));
        const instanceName = `events-${nameParts.join("-")}`;

        const handle = await context.writeResource(
          "event_list",
          instanceName,
          {
            startFilter: args.start ?? null,
            endFilter: args.end ?? null,
            daysFilter: args.days ?? null,
            dateFirst,
            dateLast,
            page: args.page,
            pp: args.pp,
            pagesFetched,
            totalPages: effectiveTotalPages,
            count: collected.length,
            truncated,
            events: collected,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
