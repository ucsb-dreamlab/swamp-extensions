/**
 * Queries the UCSB Academic Quarter Calendar API v1 for current and historical
 * quarters and sessions using a vault-backed `ucsb-api-key` header.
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

const DEFAULT_BASE_URL = "https://api.ucsb.edu/academics";
const DEFAULT_API_VERSION = "1.0";
const QUARTER_CODE_REGEX = /^\d{5}$/;
const DATE_YYYYMMDD_REGEX = /^\d{8}$/;

const SearchTypeSchema = z.enum(["firstdayofquarter", "lastdayoffinals"]);

type SearchType = z.infer<typeof SearchTypeSchema>;

const GlobalArgsSchema = z.object({
  apiKey: z.string().min(1).meta({ sensitive: true }).describe(
    "UCSB API key sent in the ucsb-api-key header " +
      "(wire from a vault with ${{ vault.get(default, UCSB_API_KEY) }}).",
  ),
  baseUrl: z.string().url().refine(
    (value) => value.startsWith("https://"),
    { message: "baseUrl must use https:// to protect the ucsb-api-key header" },
  ).default(DEFAULT_BASE_URL).describe(
    "Base URL for the UCSB Academics API " +
      "(defaults to https://api.ucsb.edu/academics).",
  ),
  apiVersion: z.string().min(1).default(DEFAULT_API_VERSION).describe(
    "Requested API version sent in the ucsb-api-version header.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const QuarterCalendarSchema = z.object({
  quarter: z.string(),
  qyy: z.string().nullable(),
  name: z.string().nullable(),
  category: z.string().nullable(),
  academicYear: z.string().nullable(),
  firstDayOfClasses: z.string().nullable(),
  lastDayOfClasses: z.string().nullable(),
  firstDayOfFinals: z.string().nullable(),
  lastDayOfFinals: z.string().nullable(),
  firstDayOfQuarter: z.string().nullable(),
  lastDayOfSchedule: z.string().nullable(),
  pass1Begin: z.string().nullable(),
  pass2Begin: z.string().nullable(),
  pass3Begin: z.string().nullable(),
  feeDeadline: z.string().nullable(),
  lastDayToAddUnderGrad: z.string().nullable(),
  lastDayToAddGrad: z.string().nullable(),
  lastDayThirdWeek: z.string().nullable(),
});

type QuarterCalendar = z.infer<typeof QuarterCalendarSchema>;

const CurrentQuarterResourceSchema = QuarterCalendarSchema.extend({
  searchType: SearchTypeSchema,
  fetchedAt: z.string(),
});

const QuarterListResourceSchema = z.object({
  quarterFilter: z.string().nullable(),
  dateFilter: z.string().nullable(),
  searchType: SearchTypeSchema.nullable(),
  count: z.number().int(),
  quarters: z.array(QuarterCalendarSchema),
  fetchedAt: z.string(),
});

const SessionCalendarSchema = z.object({
  quarter: z.string(),
  sessionNumber: z.string().nullable(),
  firstDayOfClasses: z.string().nullable(),
  firstDayOfFinals: z.string().nullable(),
  lastDayOfClasses: z.string().nullable(),
  lastDayOfFinals: z.string().nullable(),
  lastDayToAddGrad: z.string().nullable(),
  lastDayToAddUnderGrad: z.string().nullable(),
  lastDayToCancel: z.string().nullable(),
  lastDayToDropGrad: z.string().nullable(),
  lastDayToDropUnderGrad: z.string().nullable(),
});

type SessionCalendar = z.infer<typeof SessionCalendarSchema>;

const CurrentSessionResourceSchema = z.object({
  active: z.boolean(),
  count: z.number().int(),
  sessions: z.array(SessionCalendarSchema),
  fetchedAt: z.string(),
});

const SessionListResourceSchema = z.object({
  quarterFilter: z.string().nullable(),
  dateFilter: z.string().nullable(),
  count: z.number().int(),
  sessions: z.array(SessionCalendarSchema),
  fetchedAt: z.string(),
});

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return String(value);
}

function normalizeQuarterCalendar(raw: unknown): QuarterCalendar {
  if (!isRecord(raw)) {
    throw new Error(
      "UCSB Academic Calendar API returned a non-object quarter entry.",
    );
  }
  const quarter = asNullableString(raw.quarter);
  if (!quarter) {
    throw new Error(
      "UCSB Academic Calendar API quarter entry is missing 'quarter'.",
    );
  }
  return {
    quarter,
    qyy: asNullableString(raw.qyy),
    name: asNullableString(raw.name),
    category: asNullableString(raw.category),
    academicYear: asNullableString(raw.academicYear),
    firstDayOfClasses: asNullableString(raw.firstDayOfClasses),
    lastDayOfClasses: asNullableString(raw.lastDayOfClasses),
    firstDayOfFinals: asNullableString(raw.firstDayOfFinals),
    lastDayOfFinals: asNullableString(raw.lastDayOfFinals),
    firstDayOfQuarter: asNullableString(raw.firstDayOfQuarter),
    lastDayOfSchedule: asNullableString(raw.lastDayOfSchedule),
    pass1Begin: asNullableString(raw.pass1Begin),
    pass2Begin: asNullableString(raw.pass2Begin),
    pass3Begin: asNullableString(raw.pass3Begin),
    feeDeadline: asNullableString(raw.feeDeadline),
    lastDayToAddUnderGrad: asNullableString(raw.lastDayToAddUnderGrad),
    lastDayToAddGrad: asNullableString(raw.lastDayToAddGrad),
    lastDayThirdWeek: asNullableString(raw.lastDayThirdWeek),
  };
}

function normalizeSessionCalendar(raw: unknown): SessionCalendar {
  if (!isRecord(raw)) {
    throw new Error(
      "UCSB Academic Calendar API returned a non-object session entry.",
    );
  }
  const quarter = asNullableString(raw.quarter);
  if (!quarter) {
    throw new Error(
      "UCSB Academic Calendar API session entry is missing 'quarter'.",
    );
  }
  const rawSessionNumber = asNullableString(raw.sessionNumber);
  return {
    quarter,
    sessionNumber: rawSessionNumber ? rawSessionNumber.trim() : null,
    firstDayOfClasses: asNullableString(raw.firstDayOfClasses),
    firstDayOfFinals: asNullableString(raw.firstDayOfFinals),
    lastDayOfClasses: asNullableString(raw.lastDayOfClasses),
    lastDayOfFinals: asNullableString(raw.lastDayOfFinals),
    lastDayToAddGrad: asNullableString(raw.lastDayToAddGrad),
    lastDayToAddUnderGrad: asNullableString(raw.lastDayToAddUnderGrad),
    lastDayToCancel: asNullableString(raw.lastDayToCancel),
    lastDayToDropGrad: asNullableString(raw.lastDayToDropGrad),
    lastDayToDropUnderGrad: asNullableString(raw.lastDayToDropUnderGrad),
  };
}

function ucsbCalendarGet(
  globalArgs: GlobalArgs,
  path: string,
  params?: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<unknown> {
  const baseUrl = normalizeBaseUrl(globalArgs.baseUrl);
  const url = new URL(`${baseUrl}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, value);
      }
    }
  }

  return ucsbApiGet({
    apiLabel: "UCSB Academic Calendar API",
    apiKey: globalArgs.apiKey,
    apiVersion: globalArgs.apiVersion,
    url: url.toString(),
    pathLabel: path,
    signal,
  });
}

/** Behavior definition for the UCSB Academic Quarter Calendar API v1. */
export const behavior = {
  type: "@ucsb-dreamlab/academic-calendar",
  version: "2026.12.09.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    current_quarter: {
      description: "Current UCSB academic quarter from the Registrar calendar",
      schema: CurrentQuarterResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    quarter_list: {
      description: "UCSB academic quarters matching the requested criteria",
      schema: QuarterListResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    current_session: {
      description: "Current UCSB academic session calendar entry",
      schema: CurrentSessionResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    session_list: {
      description: "UCSB academic sessions matching the requested criteria",
      schema: SessionListResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    get_current_quarter: {
      description: "Fetch the current UCSB academic quarter for today's date",
      arguments: z.object({
        type: SearchTypeSchema.default("firstdayofquarter").describe(
          "Boundary used to select the current quarter: " +
            "'firstdayofquarter' (default) or 'lastdayoffinals'.",
        ),
      }),
      execute: async (
        args: { type: SearchType },
        context: BehaviorContext<GlobalArgs>,
      ) => {
        context.logger?.info(
          "Fetching current UCSB academic quarter with searchType={searchType}",
          { searchType: args.type },
        );

        const raw = await ucsbCalendarGet(
          context.globalArgs,
          "/quartercalendar/v1/quarters/current",
          { type: args.type },
          context.signal,
        );
        const quarter = normalizeQuarterCalendar(raw);

        context.logger?.info(
          "Fetched current UCSB academic quarter {quarter} ({name})",
          { quarter: quarter.quarter, name: quarter.name ?? "unknown" },
        );

        const handle = await context.writeResource(
          "current_quarter",
          "current-quarter",
          {
            ...quarter,
            searchType: args.type,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    list_quarters: {
      description:
        "Search UCSB academic quarters (all quarters, by YYYYQ code, or by " +
        "YYYYMMDD date)",
      arguments: z.object({
        quarter: z.string().regex(
          QUARTER_CODE_REGEX,
          "quarter must be a 5-digit YYYYQ code (e.g. 20264)",
        ).optional().describe(
          "Specific quarter code in YYYYQ format (e.g. 20264 for Fall 2026). " +
            "When set, date and type are ignored by the API.",
        ),
        date: z.string().regex(
          DATE_YYYYMMDD_REGEX,
          "date must be in YYYYMMDD format (e.g. 20261207)",
        ).optional().describe(
          "Date within a quarter in YYYYMMDD format.",
        ),
        type: SearchTypeSchema.optional().describe(
          "Used with date: 'firstdayofquarter' (default) or 'lastdayoffinals'.",
        ),
      }),
      execute: async (
        args: { quarter?: string; date?: string; type?: SearchType },
        context: BehaviorContext<GlobalArgs>,
      ) => {
        const quarterFilter = args.quarter ?? null;
        const dateFilter = args.date ?? null;
        const searchType = args.type ?? null;

        context.logger?.info(
          "Listing UCSB academic quarters (quarter={quarter}, date={date})",
          {
            quarter: quarterFilter ?? "all",
            date: dateFilter ?? "none",
          },
        );

        const raw = await ucsbCalendarGet(
          context.globalArgs,
          "/quartercalendar/v1/quarters",
          {
            quarter: args.quarter,
            date: args.date,
            type: args.type,
          },
          context.signal,
        );
        if (!Array.isArray(raw)) {
          throw new Error(
            "UCSB Academic Calendar API /quarters did not return an array.",
          );
        }
        const quarters = raw.map(normalizeQuarterCalendar);

        context.logger?.info(
          "Listed {count} UCSB academic quarters",
          { count: quarters.length },
        );

        const instanceName = quarterFilter
          ? `quarters-${quarterFilter}`
          : dateFilter
          ? `quarters-date-${dateFilter}`
          : "quarters";

        const handle = await context.writeResource(
          "quarter_list",
          instanceName,
          {
            quarterFilter,
            dateFilter,
            searchType,
            count: quarters.length,
            quarters,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    get_current_session: {
      description:
        "Fetch active UCSB academic session(s) for today's date (empty " +
        "outside Summer sessions)",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: BehaviorContext<GlobalArgs>,
      ) => {
        context.logger?.info("Fetching current UCSB academic session");

        const raw = await ucsbCalendarGet(
          context.globalArgs,
          "/quartercalendar/v1/sessions/current",
          undefined,
          context.signal,
        );

        let sessions: SessionCalendar[];
        if (raw === null || raw === undefined) {
          sessions = [];
        } else if (Array.isArray(raw)) {
          sessions = raw.map(normalizeSessionCalendar);
        } else if (isRecord(raw)) {
          sessions = [normalizeSessionCalendar(raw)];
        } else {
          throw new Error(
            "UCSB Academic Calendar API /sessions/current returned an " +
              "unexpected payload type.",
          );
        }

        context.logger?.info(
          "Fetched {count} current UCSB academic session(s)",
          { count: sessions.length },
        );

        const handle = await context.writeResource(
          "current_session",
          "current-session",
          {
            active: sessions.length > 0,
            count: sessions.length,
            sessions,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    list_sessions: {
      description:
        "List UCSB academic sessions, optionally filtered by quarter or date",
      arguments: z.object({
        quarter: z.string().regex(
          QUARTER_CODE_REGEX,
          "quarter must be a 5-digit YYYYQ code (e.g. 20263)",
        ).optional().describe(
          "Quarter code in YYYYQ format (e.g. 20263 for Summer 2026).",
        ),
        date: z.string().regex(
          DATE_YYYYMMDD_REGEX,
          "date must be in YYYYMMDD format (e.g. 20260715)",
        ).optional().describe(
          "Date in YYYYMMDD format.",
        ),
      }),
      execute: async (
        args: { quarter?: string; date?: string },
        context: BehaviorContext<GlobalArgs>,
      ) => {
        const quarterFilter = args.quarter ?? null;
        const dateFilter = args.date ?? null;

        context.logger?.info(
          "Listing UCSB academic sessions (quarter={quarter}, date={date})",
          {
            quarter: quarterFilter ?? "all",
            date: dateFilter ?? "none",
          },
        );

        const raw = await ucsbCalendarGet(
          context.globalArgs,
          "/quartercalendar/v1/sessions",
          {
            quarter: args.quarter,
            date: args.date,
          },
          context.signal,
        );
        if (!Array.isArray(raw)) {
          throw new Error(
            "UCSB Academic Calendar API /sessions did not return an array.",
          );
        }
        const sessions = raw.map(normalizeSessionCalendar);

        context.logger?.info(
          "Listed {count} UCSB academic sessions",
          { count: sessions.length },
        );

        const instanceName = quarterFilter
          ? `sessions-${quarterFilter}`
          : dateFilter
          ? `sessions-date-${dateFilter}`
          : "sessions";

        const handle = await context.writeResource(
          "session_list",
          instanceName,
          {
            quarterFilter,
            dateFilter,
            count: sessions.length,
            sessions,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
