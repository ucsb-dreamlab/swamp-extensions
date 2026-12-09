/**
 * Lists and audits Esri ArcGIS Online organization members via the Portal REST
 * API (`/sharing/rest/portals/{portalId}/users`) using OAuth 2.0
 * `client_credentials` authentication.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  agoPortalPost,
  asNullableBoolean,
  asNullableInt,
  asNullableNumber,
  asNullableString,
  asStringArray,
  type BehaviorContext,
  DEFAULT_AGO_TOKEN_URL,
  fetchAgoAppToken,
  isRecord,
  normalizeBaseUrl,
  resolvePortalInfo,
} from "./ago_client.ts";

const MAX_PAGE_SIZE = 100;
const MS_PER_DAY = 86_400_000;
const DATE_ISO_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const INSTANCE_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

const GlobalArgsSchema = z.object({
  portalUrl: z.string().url().refine(
    (value) => value.startsWith("https://"),
    {
      message: "portalUrl must use https:// to protect ArcGIS access tokens",
    },
  ).describe(
    "ArcGIS Online organization portal URL " +
      "(e.g. https://example.maps.arcgis.com).",
  ),
  clientId: z.string().min(1).meta({ sensitive: true }).describe(
    "OAuth 2.0 application client ID " +
      "(wire from a vault with ${{ vault.get(default, AGO_API_CLIENT_ID) }}).",
  ),
  clientSecret: z.string().min(1).meta({ sensitive: true }).describe(
    "OAuth 2.0 application client secret " +
      "(wire from a vault with " +
      "${{ vault.get(default, AGO_API_CLIENT_SECRET) }}).",
  ),
  portalId: z.string().min(1).optional().describe(
    "Optional ArcGIS Online organization ID; resolved automatically via " +
      "/sharing/rest/portals/self when omitted.",
  ),
  tokenUrl: z.string().url().refine(
    (value) => value.startsWith("https://"),
    {
      message: "tokenUrl must use https:// to protect OAuth credentials",
    },
  ).default(DEFAULT_AGO_TOKEN_URL).describe(
    "OAuth 2.0 token endpoint " +
      "(defaults to https://www.arcgis.com/sharing/rest/oauth2/token).",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const AgoUserRecordSchema = z.object({
  id: z.string(),
  username: z.string(),
  fullName: z.string().nullable(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  email: z.string().nullable(),
  emailStatus: z.string().nullable(),
  idpUsername: z.string().nullable(),
  provider: z.string().nullable(),
  role: z.string().nullable(),
  roleId: z.string().nullable(),
  level: z.string().nullable(),
  userType: z.string().nullable(),
  userLicenseTypeId: z.string().nullable(),
  access: z.string().nullable(),
  disabled: z.boolean().nullable(),
  mfaEnabled: z.boolean().nullable(),
  lastLogin: z.number().int().nullable(),
  lastLoginIso: z.string().nullable(),
  neverLoggedIn: z.boolean(),
  daysSinceLastLogin: z.number().int().nullable(),
  created: z.number().int().nullable(),
  createdIso: z.string().nullable(),
  modified: z.number().int().nullable(),
  modifiedIso: z.string().nullable(),
  assignedCredits: z.number().nullable(),
  availableCredits: z.number().nullable(),
  storageUsage: z.number().nullable(),
  storageQuota: z.number().nullable(),
  categories: z.array(z.string()),
  tags: z.array(z.string()),
});

type AgoUserRecord = z.infer<typeof AgoUserRecordSchema>;

const UserListResourceSchema = z.object({
  portalUrl: z.string(),
  portalId: z.string(),
  portalName: z.string().nullable(),
  start: z.number().int(),
  pageSize: z.number().int(),
  pagesFetched: z.number().int(),
  totalInPortal: z.number().int(),
  fetchedCount: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  inactiveDaysFilter: z.number().int().nullable(),
  lastLoginBeforeFilter: z.string().nullable(),
  cutoffIso: z.string().nullable(),
  includeNeverLoggedIn: z.boolean(),
  includeDisabled: z.boolean(),
  sortField: z.string(),
  sortOrder: z.string(),
  users: z.array(AgoUserRecordSchema),
  fetchedAt: z.string(),
});

const ListUsersArgsSchema = z.object({
  start: z.number().int().min(1).default(1).describe(
    "1-based starting user index for pagination (default 1).",
  ),
  pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(MAX_PAGE_SIZE)
    .describe("Users fetched per API page (1-100, default 100)."),
  fetchAll: z.boolean().default(true).describe(
    "Automatically paginate starting at start up to maxPages (default true).",
  ),
  maxPages: z.number().int().min(1).max(1000).default(100).describe(
    "Maximum API pages to fetch when fetchAll is true (default 100).",
  ),
  sortField: z.enum([
    "username",
    "fullname",
    "created",
    "lastlogin",
    "mfaenabled",
    "level",
    "role",
  ]).default("lastlogin").describe(
    "Portal API sort field (default lastlogin).",
  ),
  sortOrder: z.enum(["asc", "desc"]).default("asc").describe(
    "Portal API sort direction (asc or desc, default asc).",
  ),
  inactiveDays: z.number().int().min(1).optional().describe(
    "Filter to users whose last login is older than this many days " +
      "(cannot be combined with lastLoginBefore).",
  ),
  lastLoginBefore: z.string().regex(
    DATE_ISO_REGEX,
    "lastLoginBefore must be in YYYY-MM-DD format (e.g. 2026-01-01)",
  ).optional().describe(
    "Filter to users whose last login is before this UTC date (YYYY-MM-DD; " +
      "cannot be combined with inactiveDays).",
  ),
  includeNeverLoggedIn: z.boolean().default(true).describe(
    "When filtering by inactiveDays or lastLoginBefore, include users who " +
      "have never logged in (default true).",
  ),
  includeDisabled: z.boolean().default(true).describe(
    "Include disabled accounts in the output list (default true).",
  ),
  provider: z.enum([
    "arcgis",
    "enterprise",
    "facebook",
    "google",
    "apple",
    "github",
  ]).optional().describe("Filter by identity provider (e.g. enterprise)."),
  role: z.string().min(1).optional().describe(
    "Filter by role (org_admin, org_publisher, org_user, or custom role ID).",
  ),
  userLicenseType: z.string().min(1).optional().describe(
    "Filter by user license type ID (e.g. creatorUT, viewerUT).",
  ),
  username: z.string().min(1).optional().describe(
    "Filter by username substring.",
  ),
  fullname: z.string().min(1).optional().describe(
    "Filter by full name substring.",
  ),
  firstname: z.string().min(1).optional().describe(
    "Filter by first name substring.",
  ),
  lastname: z.string().min(1).optional().describe(
    "Filter by last name substring.",
  ),
  categories: z.string().min(1).optional().describe(
    "Filter by member categories (or 'null' for uncategorized members).",
  ),
  applyFiltersIntersection: z.boolean().optional().describe(
    "Combine multiple portal API filters with AND (true) or OR (false).",
  ),
  instanceName: z.string().regex(
    INSTANCE_NAME_REGEX,
    "instanceName must match /^[a-z0-9][a-z0-9_-]*$/",
  ).optional().describe(
    "Optional output resource instance name for stable workflow references.",
  ),
}).refine(
  (args) =>
    !(args.inactiveDays !== undefined && args.lastLoginBefore !== undefined),
  { message: "inactiveDays and lastLoginBefore cannot be specified together" },
);

type ListUsersArgs = z.infer<typeof ListUsersArgsSchema>;

function sanitizeSegment(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function epochMsToIso(epochMs: number | null): string | null {
  if (epochMs === null || epochMs <= 0) return null;
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeUser(raw: unknown, nowMs: number): AgoUserRecord {
  if (!isRecord(raw)) {
    throw new Error("ArcGIS Online users API returned a non-object user.");
  }

  const username = asNullableString(raw.username);
  if (username === null) {
    throw new Error(
      "ArcGIS Online users API returned a user entry without 'username'.",
    );
  }
  const id = asNullableString(raw.id) ?? username;

  const rawLastLogin = asNullableInt(raw.lastLogin);
  const neverLoggedIn = rawLastLogin === null || rawLastLogin <= 0;
  const lastLogin = neverLoggedIn ? null : rawLastLogin;
  const lastLoginIso = epochMsToIso(lastLogin);
  const daysSinceLastLogin = lastLogin !== null
    ? Math.max(0, Math.floor((nowMs - lastLogin) / MS_PER_DAY))
    : null;

  const rawCreated = asNullableInt(raw.created);
  const created = rawCreated !== null && rawCreated > 0 ? rawCreated : null;
  const rawModified = asNullableInt(raw.modified);
  const modified = rawModified !== null && rawModified > 0 ? rawModified : null;

  return {
    id,
    username,
    fullName: asNullableString(raw.fullName),
    firstName: asNullableString(raw.firstName),
    lastName: asNullableString(raw.lastName),
    email: asNullableString(raw.email),
    emailStatus: asNullableString(raw.emailStatus),
    idpUsername: asNullableString(raw.idpUsername),
    provider: asNullableString(raw.provider),
    role: asNullableString(raw.role),
    roleId: asNullableString(raw.roleId),
    level: asNullableString(raw.level),
    userType: asNullableString(raw.userType),
    userLicenseTypeId: asNullableString(raw.userLicenseTypeId),
    access: asNullableString(raw.access),
    disabled: asNullableBoolean(raw.disabled),
    mfaEnabled: asNullableBoolean(raw.mfaEnabled),
    lastLogin,
    lastLoginIso,
    neverLoggedIn,
    daysSinceLastLogin,
    created,
    createdIso: epochMsToIso(created),
    modified,
    modifiedIso: epochMsToIso(modified),
    assignedCredits: asNullableNumber(raw.assignedCredits),
    availableCredits: asNullableNumber(raw.availableCredits),
    storageUsage: asNullableNumber(raw.storageUsage),
    storageQuota: asNullableNumber(raw.storageQuota),
    categories: asStringArray(raw.categories),
    tags: asStringArray(raw.tags),
  };
}

function buildPortalUserParams(
  args: ListUsersArgs,
  start: number,
): Record<string, string> {
  const params: Record<string, string> = {
    start: String(start),
    num: String(args.pageSize),
    sortField: args.sortField,
    sortOrder: args.sortOrder,
  };
  if (args.provider !== undefined) params.provider = args.provider;
  if (args.role !== undefined) params.role = args.role;
  if (args.userLicenseType !== undefined) {
    params.userLicenseType = args.userLicenseType;
  }
  if (args.username !== undefined) params.username = args.username;
  if (args.fullname !== undefined) params.fullname = args.fullname;
  if (args.firstname !== undefined) params.firstname = args.firstname;
  if (args.lastname !== undefined) params.lastname = args.lastname;
  if (args.categories !== undefined) params.categories = args.categories;
  if (args.applyFiltersIntersection !== undefined) {
    params.applyFiltersIntersection = String(args.applyFiltersIntersection);
  }
  return params;
}

function computeCutoffMs(args: ListUsersArgs, nowMs: number): number | null {
  if (args.inactiveDays !== undefined) {
    return nowMs - args.inactiveDays * MS_PER_DAY;
  }
  if (args.lastLoginBefore !== undefined) {
    const parsed = Date.parse(`${args.lastLoginBefore}T00:00:00.000Z`);
    if (
      Number.isNaN(parsed) ||
      new Date(parsed).toISOString().slice(0, 10) !== args.lastLoginBefore
    ) {
      throw new Error(
        `Invalid lastLoginBefore calendar date: ${args.lastLoginBefore}`,
      );
    }
    return parsed;
  }
  return null;
}

function filterUsers(
  users: AgoUserRecord[],
  args: ListUsersArgs,
  cutoffMs: number | null,
): AgoUserRecord[] {
  return users.filter((user) => {
    if (!args.includeDisabled && user.disabled === true) {
      return false;
    }
    if (cutoffMs !== null) {
      if (user.neverLoggedIn || user.lastLogin === null) {
        return args.includeNeverLoggedIn;
      }
      return user.lastLogin < cutoffMs;
    }
    return true;
  });
}

function buildInstanceName(args: ListUsersArgs): string {
  if (args.instanceName) return args.instanceName;
  const parts = [
    args.inactiveDays !== undefined ? `inactive-${args.inactiveDays}d` : null,
    args.lastLoginBefore !== undefined
      ? `before-${sanitizeSegment(args.lastLoginBefore)}`
      : null,
    !args.includeDisabled ? "active-only" : null,
    args.provider ? `provider-${sanitizeSegment(args.provider)}` : null,
    args.role ? `role-${sanitizeSegment(args.role)}` : null,
    args.userLicenseType
      ? `license-${sanitizeSegment(args.userLicenseType)}`
      : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? `users-${parts.join("-")}` : "users-all";
}

/** Behavior definition for listing ArcGIS Online organization users. */
export const behavior = {
  type: "@ucsb-dreamlab/esri-ago-users",
  version: "2026.12.09.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    user_list: {
      description:
        "Paginated list of ArcGIS Online organization users with login metadata",
      schema: UserListResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list_users: {
      description:
        "List ArcGIS Online organization users with pagination, API filters, " +
        "and optional last-login inactivity filtering",
      arguments: ListUsersArgsSchema,
      execute: async (
        args: ListUsersArgs,
        context: BehaviorContext<GlobalArgs>,
      ) => {
        const portalUrl = normalizeBaseUrl(context.globalArgs.portalUrl);

        context.logger?.info(
          "Listing ArcGIS Online users (portal={portalUrl}, " +
            "inactiveDays={inactiveDays}, lastLoginBefore={lastLoginBefore}, " +
            "fetchAll={fetchAll})",
          {
            portalUrl,
            inactiveDays: args.inactiveDays ?? "none",
            lastLoginBefore: args.lastLoginBefore ?? "none",
            fetchAll: args.fetchAll,
          },
        );

        const nowMs = Date.now();
        const cutoffMs = computeCutoffMs(args, nowMs);

        const { accessToken } = await fetchAgoAppToken({
          clientId: context.globalArgs.clientId,
          clientSecret: context.globalArgs.clientSecret,
          tokenUrl: context.globalArgs.tokenUrl,
          signal: context.signal,
        });

        let portalId = context.globalArgs.portalId;
        let portalName: string | null = null;
        if (!portalId) {
          const info = await resolvePortalInfo({
            portalUrl,
            token: accessToken,
            signal: context.signal,
          });
          portalId = info.portalId;
          portalName = info.portalName;
        }

        const collected: AgoUserRecord[] = [];
        let pagesFetched = 0;
        let currentStart = args.start;
        let totalInPortal = 0;
        let nextStart = -1;
        const limitPages = args.fetchAll ? args.maxPages : 1;

        while (pagesFetched < limitPages) {
          const response = await agoPortalPost({
            portalUrl,
            path: `portals/${encodeURIComponent(portalId)}/users`,
            token: accessToken,
            params: buildPortalUserParams(args, currentStart),
            operationLabel: "ArcGIS Online list users",
            signal: context.signal,
          });

          if (!Array.isArray(response.users)) {
            throw new Error(
              "ArcGIS Online list users returned an unexpected response " +
                "shape (missing 'users' array).",
            );
          }

          const reportedTotal = asNullableInt(response.total);
          if (reportedTotal !== null) {
            totalInPortal = reportedTotal;
          }

          const pageUsers = response.users.map((entry) =>
            normalizeUser(entry, nowMs)
          );
          collected.push(...pageUsers);
          pagesFetched += 1;

          const reportedNext = asNullableInt(response.nextStart);
          nextStart = reportedNext !== null ? reportedNext : -1;

          if (pageUsers.length === 0 || nextStart <= 0) {
            nextStart = -1;
            break;
          }
          currentStart = nextStart;
        }

        const truncated = nextStart > 0;
        const filteredUsers = filterUsers(collected, args, cutoffMs);

        context.logger?.info(
          "Fetched {fetched} of {total} ArcGIS Online user(s) across {pages} " +
            "page(s); {matched} matched filters (truncated={truncated})",
          {
            fetched: collected.length,
            total: totalInPortal,
            pages: pagesFetched,
            matched: filteredUsers.length,
            truncated,
          },
        );

        const instanceName = buildInstanceName(args);
        const handle = await context.writeResource(
          "user_list",
          instanceName,
          {
            portalUrl,
            portalId,
            portalName,
            start: args.start,
            pageSize: args.pageSize,
            pagesFetched,
            totalInPortal,
            fetchedCount: collected.length,
            count: filteredUsers.length,
            truncated,
            inactiveDaysFilter: args.inactiveDays ?? null,
            lastLoginBeforeFilter: args.lastLoginBefore ?? null,
            cutoffIso: cutoffMs !== null
              ? new Date(cutoffMs).toISOString()
              : null,
            includeNeverLoggedIn: args.includeNeverLoggedIn,
            includeDisabled: args.includeDisabled,
            sortField: args.sortField,
            sortOrder: args.sortOrder,
            users: filteredUsers,
            fetchedAt: new Date(nowMs).toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
