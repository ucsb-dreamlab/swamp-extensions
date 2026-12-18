/**
 * Interacts with a Coder deployment via the Coder REST API (and `coder` CLI
 * for template pushes) using vault-backed admin credentials or an explicit
 * session token.
 *
 * @module
 */

import { z } from "npm:zod@4.6.7";

const API_PAGE_LIMIT = 100;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const DEFAULT_POLICIES_URL = "https://dreamlab.ucsb.edu/coder.html#policies";
const DEFAULT_FILE_TRANSFER_GUIDE_URL =
  "https://dreamlab.ucsb.edu/guides/file-transfer.html";
const DEFAULT_TO_RECIPIENT = "dreamlab@library.ucsb.edu";
const DEFAULT_SIGN_OFF = "DREAM Lab";

const QUARTER_SEASONS = ["winter", "spring", "summer", "fall"] as const;
type QuarterSeason = (typeof QUARTER_SEASONS)[number];

const SEASON_METADATA: Record<
  QuarterSeason,
  { label: string; ucsbCode: string }
> = {
  winter: { label: "Winter", ucsbCode: "1" },
  spring: { label: "Spring", ucsbCode: "2" },
  summer: { label: "Summer", ucsbCode: "3" },
  fall: { label: "Fall", ucsbCode: "4" },
};

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export interface ParsedQuarter {
  quarter: string;
  year: number;
  season: QuarterSeason;
  label: string;
  ucsbQuarterCode: string;
}

const GlobalArgsSchema = z.object({
  endpoint: z.string().url().describe(
    "Coder server URL, e.g. https://coder.dreamlab.ucsb.edu.",
  ),
  coderBinary: z.string().default("coder").describe(
    "Path or name of the coder CLI binary.",
  ),
  adminEmail: z.string().email().optional().describe(
    "Admin email used with adminPassword to mint an ephemeral session token.",
  ),
  adminPassword: z.string().meta({ sensitive: true }).optional().describe(
    "Admin password sourced from a vault for ephemeral login.",
  ),
  token: z.string().meta({ sensitive: true }).optional().describe(
    "Optional explicit Coder session token (overrides adminEmail/adminPassword).",
  ),
  organization: z.string().optional().describe(
    "Optional default Coder organization name or UUID.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const WorkspaceItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  owner: z.string(),
  ownerName: z.string(),
  ownerEmail: z.string(),
  templateName: z.string(),
  status: z.string(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  lastUsedAt: z.string().optional(),
});

type WorkspaceItem = z.infer<typeof WorkspaceItemSchema>;

const TemplateItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  defaultTtlMs: z.number().int(),
  activityBumpMs: z.number().int(),
  activeVersionId: z.string(),
  activeVersionName: z.string(),
});

export type TemplateItem = z.infer<typeof TemplateItemSchema>;

interface CommandOutput {
  success: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

interface ApiSessionContext {
  endpoint: string;
  token: string;
}

interface SessionContext extends ApiSessionContext {
  env: Record<string, string>;
}

interface BehaviorContext {
  globalArgs: GlobalArgs;
  logger?: { info: (msg: string) => void };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

interface NormalizedUser {
  id: string;
  username: string;
  name: string;
  email: string;
  status: string;
  roles: string[];
}

function normalizeEndpoint(url: string): string {
  return url.replace(/\/+$/, "");
}

function expandPath(inputPath: string): string {
  if (inputPath === "~" || inputPath.startsWith("~/")) {
    const home = Deno.env.get("HOME");
    if (!home) {
      throw new Error(
        "HOME environment variable is not set for '~' expansion.",
      );
    }
    return inputPath === "~" ? home : `${home}/${inputPath.slice(2)}`;
  }
  return inputPath;
}

/**
 * Extract Terraform input variable names declared in an HCL file, ignoring
 * `#`, `//`, and block comments.
 */
export function parseDeclaredTfVariables(hcl: string): Set<string> {
  const withoutBlockComments = hcl.replace(/\/\*[\s\S]*?\*\//g, "");
  const declared = new Set<string>();
  const re =
    /^\s*variable\s+(?:"([A-Za-z_][A-Za-z0-9_-]*)"|([A-Za-z_][A-Za-z0-9_-]*))\s*\{/;
  for (const line of withoutBlockComments.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    const match = re.exec(line);
    if (match) {
      declared.add(match[1] ?? match[2]);
    }
  }
  return declared;
}

/**
 * Read all top-level `.tf` and `.tf.json` files in a template directory and
 * return the set of declared Terraform input variable names.
 */
export async function readDeclaredTfVariables(
  dirPath: string,
): Promise<Set<string>> {
  const declared = new Set<string>();
  for await (const entry of Deno.readDir(dirPath)) {
    if (!entry.isFile) continue;
    if (entry.name.endsWith(".tf")) {
      const content = await Deno.readTextFile(`${dirPath}/${entry.name}`);
      for (const name of parseDeclaredTfVariables(content)) {
        declared.add(name);
      }
    } else if (entry.name.endsWith(".tf.json")) {
      const content = await Deno.readTextFile(`${dirPath}/${entry.name}`);
      const parsed = JSON.parse(content) as {
        variable?: Record<string, unknown>;
      };
      if (parsed.variable && typeof parsed.variable === "object") {
        for (const name of Object.keys(parsed.variable)) {
          declared.add(name);
        }
      }
    }
  }
  return declared;
}

/**
 * Verify that a template directory exists and contains at least one Terraform
 * (.tf or .tf.json) file before invoking the Coder CLI.
 */
export async function validateTemplateDirectory(
  dirPath: string,
): Promise<void> {
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(dirPath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw new Error(`Template directory does not exist: '${dirPath}'.`);
    }
    throw err;
  }
  if (!stat.isDirectory) {
    throw new Error(`Template path is not a directory: '${dirPath}'.`);
  }
  let hasTfFile = false;
  for await (const entry of Deno.readDir(dirPath)) {
    if (
      entry.isFile &&
      (entry.name.endsWith(".tf") || entry.name.endsWith(".tf.json"))
    ) {
      hasTfFile = true;
      break;
    }
  }
  if (!hasTfFile) {
    throw new Error(
      `Template directory '${dirPath}' contains no .tf files.`,
    );
  }
}

async function loginWithPassword(
  endpoint: string,
  email: string,
  password: string,
): Promise<string> {
  const res = await fetch(`${endpoint}/api/v2/users/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Coder login failed at ${endpoint} (HTTP ${res.status}): ${body.trim()}`,
    );
  }
  const data = await res.json() as { session_token?: string };
  if (!data.session_token) {
    throw new Error(`Coder login at ${endpoint} returned no session_token.`);
  }
  return data.session_token;
}

async function logoutSession(endpoint: string, token: string): Promise<void> {
  try {
    await fetch(`${endpoint}/api/v2/users/logout`, {
      method: "POST",
      headers: { "Coder-Session-Token": token },
    });
  } catch {
    // Best-effort cleanup of the ephemeral session token.
  }
}

async function withCoderApiSession<T>(
  globalArgs: GlobalArgs,
  fn: (session: ApiSessionContext) => Promise<T>,
): Promise<T> {
  const endpoint = normalizeEndpoint(globalArgs.endpoint);
  let token = globalArgs.token;
  let ephemeral = false;

  if (!token) {
    if (!globalArgs.adminEmail || !globalArgs.adminPassword) {
      throw new Error(
        "Provide either 'token' or both 'adminEmail' and 'adminPassword'.",
      );
    }
    token = await loginWithPassword(
      endpoint,
      globalArgs.adminEmail,
      globalArgs.adminPassword,
    );
    ephemeral = true;
  }

  try {
    return await fn({ endpoint, token });
  } finally {
    if (ephemeral) {
      await logoutSession(endpoint, token);
    }
  }
}

async function withCoderSession<T>(
  globalArgs: GlobalArgs,
  fn: (session: SessionContext) => Promise<T>,
): Promise<T> {
  return await withCoderApiSession(globalArgs, async (apiSession) => {
    // Isolate CODER_CONFIG_DIR so local ~/.config/coderv2 sessions cannot
    // interfere with or target another Coder deployment.
    const configDir = await Deno.makeTempDir({ prefix: "swamp-coder-" });
    await Deno.chmod(configDir, 0o700);

    const env: Record<string, string> = {
      ...Deno.env.toObject(),
      CODER_URL: apiSession.endpoint,
      CODER_SESSION_TOKEN: apiSession.token,
      CODER_CONFIG_DIR: configDir,
    };
    if (globalArgs.organization) {
      env.CODER_ORGANIZATION = globalArgs.organization;
    }

    try {
      return await fn({ ...apiSession, env });
    } finally {
      await Deno.remove(configDir, { recursive: true }).catch(() => {});
    }
  });
}

async function coderApiGet<T>(
  session: ApiSessionContext,
  path: string,
  params?: Record<string, string>,
): Promise<T> {
  const url = new URL(`${session.endpoint}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
  }
  const res = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "Coder-Session-Token": session.token,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `GET ${path} failed at ${session.endpoint} (HTTP ${res.status}): ` +
        body.trim(),
    );
  }
  return await res.json() as T;
}

async function coderApiPatch<T>(
  session: ApiSessionContext,
  path: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${session.endpoint}${path}`, {
    method: "PATCH",
    headers: {
      "Coder-Session-Token": session.token,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `PATCH ${path} failed at ${session.endpoint} (HTTP ${res.status}): ` +
        body.trim(),
    );
  }
  return await res.json() as T;
}

/**
 * Convert a non-negative duration in hours to integer milliseconds for Coder's
 * template scheduling API fields (`default_ttl_ms`, `activity_bump_ms`).
 */
export function hoursToMs(hours: number, fieldName: string): number {
  if (!Number.isFinite(hours) || hours < 0) {
    throw new Error(`'${fieldName}' must be a non-negative number of hours.`);
  }
  return Math.round(hours * 60 * 60 * 1000);
}

/**
 * Build a PATCH /api/v2/templates/{id} request body from provided settings.
 * Omitted fields are left out so Coder preserves their existing values.
 */
export function buildTemplateMetaPatch(args: {
  displayName?: string;
  description?: string;
  defaultTtlHours?: number;
  activityBumpHours?: number;
}): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (args.displayName !== undefined) {
    patch.display_name = args.displayName;
  }
  if (args.description !== undefined) {
    patch.description = args.description;
  }
  if (args.defaultTtlHours !== undefined) {
    patch.default_ttl_ms = hoursToMs(args.defaultTtlHours, "defaultTtlHours");
  }
  if (args.activityBumpHours !== undefined) {
    patch.activity_bump_ms = hoursToMs(
      args.activityBumpHours,
      "activityBumpHours",
    );
  }
  if (Object.keys(patch).length === 0) {
    throw new Error(
      "Provide at least one setting to update (displayName, description, " +
        "defaultTtlHours, or activityBumpHours).",
    );
  }
  return patch;
}

async function fetchAllUsers(
  session: ApiSessionContext,
): Promise<NormalizedUser[]> {
  const collected: Array<Record<string, unknown>> = [];
  let offset = 0;

  while (true) {
    const payload = await coderApiGet<
      | { users?: Array<Record<string, unknown>>; count?: number }
      | Array<Record<string, unknown>>
    >(session, "/api/v2/users", {
      limit: String(API_PAGE_LIMIT),
      offset: String(offset),
    });

    const page = Array.isArray(payload) ? payload : (payload.users ?? []);
    const total = Array.isArray(payload) ? page.length : (payload.count ?? 0);

    collected.push(...page);
    if (
      page.length === 0 ||
      page.length < API_PAGE_LIMIT ||
      (total > 0 && collected.length >= total)
    ) {
      break;
    }
    offset += page.length;
  }

  return collected.map((u) => {
    const roles = Array.isArray(u.roles)
      ? u.roles.map((r) =>
        typeof r === "string"
          ? r
          : String((r as Record<string, unknown>).name ?? "")
      )
      : [];
    return {
      id: String(u.id ?? ""),
      username: String(u.username ?? ""),
      name: String(u.name ?? ""),
      email: String(u.email ?? ""),
      status: String(u.status ?? ""),
      roles,
    };
  });
}

/**
 * Parse a Coder RFC3339 timestamp string, treating empty values and Go's
 * zero time (<= Unix epoch) as undefined.
 */
export function parseCoderTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms) || ms <= 0) return undefined;
  return trimmed;
}

/**
 * Resolve an inclusive lower-bound Date from either `usedWithinDays` or
 * `usedSince`. Throws if both are supplied or if `usedSince` is invalid.
 */
export function resolveUsedSinceCutoff(
  args: { usedWithinDays?: number; usedSince?: string },
  now: Date = new Date(),
): Date | undefined {
  const usedSinceRaw = args.usedSince?.trim();
  if (args.usedWithinDays !== undefined && usedSinceRaw) {
    throw new Error(
      "Provide either 'usedWithinDays' or 'usedSince', not both.",
    );
  }
  if (args.usedWithinDays !== undefined) {
    if (!Number.isFinite(args.usedWithinDays) || args.usedWithinDays <= 0) {
      throw new Error("'usedWithinDays' must be a positive number.");
    }
    const windowMs = args.usedWithinDays * 24 * 60 * 60 * 1000;
    return new Date(now.getTime() - windowMs);
  }
  if (usedSinceRaw) {
    const ms = Date.parse(usedSinceRaw);
    if (Number.isNaN(ms)) {
      throw new Error(
        `Invalid 'usedSince' timestamp '${usedSinceRaw}'; expected ISO-8601.`,
      );
    }
    return new Date(ms);
  }
  return undefined;
}

/**
 * Return true if a Coder template name belongs to the given quarter
 * (exact match like `2027-winter` or variant prefix like `2027-winter-ai`).
 */
export function matchesQuarterTemplate(
  templateName: string,
  quarter: string,
): boolean {
  const normalizedTemplate = templateName.trim().toLowerCase();
  const normalizedQuarter = quarter.trim().toLowerCase();
  return normalizedTemplate === normalizedQuarter ||
    normalizedTemplate.startsWith(`${normalizedQuarter}-`);
}

/**
 * Filter normalized workspaces by optional exact template name, quarter
 * prefix, and minimum `lastUsedAt` timestamp.
 */
export function filterWorkspaces(
  workspaces: WorkspaceItem[],
  options: { template?: string; quarter?: string; usedSince?: Date },
): WorkspaceItem[] {
  if (options.template && options.quarter) {
    throw new Error("Provide either 'template' or 'quarter', not both.");
  }
  const cutoffMs = options.usedSince?.getTime();
  return workspaces.filter((ws) => {
    if (options.template && ws.templateName !== options.template) {
      return false;
    }
    if (
      options.quarter &&
      !matchesQuarterTemplate(ws.templateName, options.quarter)
    ) {
      return false;
    }
    if (cutoffMs !== undefined) {
      const parsed = parseCoderTimestamp(ws.lastUsedAt);
      if (!parsed) return false;
      if (Date.parse(parsed) < cutoffMs) return false;
    }
    return true;
  });
}

/** Deduplicate (case-insensitively) and sort owner emails from workspaces. */
export function extractUniqueEmails(workspaces: WorkspaceItem[]): string[] {
  const uniqueByLower = new Map<string, string>();
  for (const ws of workspaces) {
    const email = ws.ownerEmail.trim();
    if (!email) continue;
    const key = email.toLowerCase();
    if (!uniqueByLower.has(key)) {
      uniqueByLower.set(key, email);
    }
  }
  return Array.from(uniqueByLower.values()).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );
}

async function fetchAllWorkspacesRaw(
  session: ApiSessionContext,
): Promise<Array<Record<string, unknown>>> {
  const collected: Array<Record<string, unknown>> = [];
  let offset = 0;

  while (true) {
    const payload = await coderApiGet<
      | { workspaces?: Array<Record<string, unknown>>; count?: number }
      | Array<Record<string, unknown>>
    >(session, "/api/v2/workspaces", {
      limit: String(API_PAGE_LIMIT),
      offset: String(offset),
    });

    const page = Array.isArray(payload) ? payload : (payload.workspaces ?? []);
    const total = Array.isArray(payload) ? page.length : (payload.count ?? 0);

    collected.push(...page);
    if (
      page.length === 0 ||
      page.length < API_PAGE_LIMIT ||
      (total > 0 && collected.length >= total)
    ) {
      break;
    }
    offset += page.length;
  }

  return collected;
}

async function fetchWorkspacesWithOwners(
  session: ApiSessionContext,
  options?: {
    template?: string;
    quarter?: string;
    usedSince?: Date;
  },
): Promise<WorkspaceItem[]> {
  const [rawWorkspaces, users] = await Promise.all([
    fetchAllWorkspacesRaw(session),
    fetchAllUsers(session),
  ]);

  const usersById = new Map<string, NormalizedUser>();
  const usersByUsername = new Map<string, NormalizedUser>();
  for (const user of users) {
    if (user.id) usersById.set(user.id, user);
    if (user.username) usersByUsername.set(user.username, user);
  }

  const normalized: WorkspaceItem[] = rawWorkspaces.map((ws) => {
    const build = ws.latest_build as Record<string, unknown> | undefined;
    const ownerId = String(ws.owner_id ?? "");
    const ownerUsername = String(ws.owner_name ?? "");
    const matchedUser = usersById.get(ownerId) ??
      usersByUsername.get(ownerUsername);
    const ownerEmail = String(ws.owner_email ?? matchedUser?.email ?? "");
    const ownerName = matchedUser?.name || ownerUsername;
    const createdAt = parseCoderTimestamp(ws.created_at);
    const updatedAt = parseCoderTimestamp(ws.updated_at);
    const lastUsedAt = parseCoderTimestamp(ws.last_used_at);
    const item: WorkspaceItem = {
      id: String(ws.id ?? ""),
      name: String(ws.name ?? ""),
      owner: ownerUsername,
      ownerName,
      ownerEmail,
      templateName: String(ws.template_name ?? ""),
      status: String(build?.status ?? "unknown"),
    };
    if (createdAt) item.createdAt = createdAt;
    if (updatedAt) item.updatedAt = updatedAt;
    if (lastUsedAt) item.lastUsedAt = lastUsedAt;
    return item;
  });

  return filterWorkspaces(normalized, {
    template: options?.template,
    quarter: options?.quarter,
    usedSince: options?.usedSince,
  });
}

async function fetchAllTemplates(
  session: ApiSessionContext,
): Promise<TemplateItem[]> {
  const raw = await coderApiGet<Array<Record<string, unknown>>>(
    session,
    "/api/v2/templates",
  );
  return raw.map((entry) => {
    const tpl = (entry.Template ?? entry) as Record<string, unknown>;
    return {
      id: String(tpl.id ?? ""),
      name: String(tpl.name ?? ""),
      displayName: String(tpl.display_name ?? ""),
      description: String(tpl.description ?? ""),
      defaultTtlMs: Number(tpl.default_ttl_ms ?? 0),
      activityBumpMs: Number(tpl.activity_bump_ms ?? 0),
      activeVersionId: String(tpl.active_version_id ?? ""),
      activeVersionName: String(tpl.active_version_name ?? ""),
    };
  });
}

/**
 * Parse a Coder quarter template slug (`YYYY-<winter|spring|summer|fall>`)
 * into structured metadata including display label and UCSB Registrar code.
 */
export function parseQuarter(input: string): ParsedQuarter {
  const trimmed = input.trim().toLowerCase();
  const match = /^(\d{4})-(winter|spring|summer|fall)$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid quarter '${input}'; expected 'YYYY-<winter|spring|summer|fall>' ` +
        `(e.g. '2026-fall').`,
    );
  }
  const year = Number.parseInt(match[1], 10);
  const season = match[2] as QuarterSeason;
  const meta = SEASON_METADATA[season];
  return {
    quarter: `${year}-${season}`,
    year,
    season,
    label: `${meta.label} ${year}`,
    ucsbQuarterCode: `${year}${meta.ucsbCode}`,
  };
}

/**
 * Return the chronological next UCSB academic quarter for a given quarter
 * (e.g. `2026-fall` -> `2027-winter`, `2026-summer` -> `2026-fall`).
 */
export function getNextQuarter(input: string | ParsedQuarter): ParsedQuarter {
  const current = typeof input === "string" ? parseQuarter(input) : input;
  const idx = QUARTER_SEASONS.indexOf(current.season);
  const nextIdx = (idx + 1) % QUARTER_SEASONS.length;
  const nextYear = nextIdx === 0 ? current.year + 1 : current.year;
  const nextSeason = QUARTER_SEASONS[nextIdx];
  return parseQuarter(`${nextYear}-${nextSeason}`);
}

/** Format a day-of-month integer with an English ordinal suffix. */
export function formatOrdinalDay(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

/**
 * Compute the first Friday strictly after an ISO calendar date string
 * (such as UCSB's `firstDayOfQuarter`, e.g. `2027-01-04T00:00:00`).
 */
export function computeFirstFridayAfter(
  isoDate: string,
): { formatted: string; isoDate: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!match) {
    throw new Error(
      `Invalid calendar date '${isoDate}'; expected YYYY-MM-DD prefix.`,
    );
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date '${isoDate}'.`);
  }

  // Strictly after the first day of the quarter: if it falls on a Friday
  // (day 5), advance 7 days to the following Friday.
  const dayOfWeek = date.getUTCDay();
  const daysUntilFriday = ((5 - dayOfWeek + 7) % 7) || 7;
  date.setUTCDate(date.getUTCDate() + daysUntilFriday);

  const outYear = date.getUTCFullYear();
  const outMonth = date.getUTCMonth();
  const outDay = date.getUTCDate();
  const weekday = WEEKDAY_NAMES[date.getUTCDay()];
  const monthName = MONTH_NAMES[outMonth];
  const paddedMonth = String(outMonth + 1).padStart(2, "0");
  const paddedDay = String(outDay).padStart(2, "0");

  return {
    formatted: `${weekday}, ${monthName} ${formatOrdinalDay(outDay)}`,
    isoDate: `${outYear}-${paddedMonth}-${paddedDay}`,
  };
}

/**
 * Evaluate whether a named template exists on a Coder server and has an
 * active version ready for users to create new workspaces from.
 */
export function evaluateTemplateAvailability(
  templates: TemplateItem[],
  templateName: string,
  endpoint: string,
): { available: boolean; template?: TemplateItem; reasons: string[] } {
  const found = templates.find((t) => t.name === templateName);
  if (!found) {
    return {
      available: false,
      reasons: [
        `Template '${templateName}' does not exist on ${endpoint}.`,
      ],
    };
  }

  const reasons: string[] = [];
  const activeId = found.activeVersionId.trim();
  if (!activeId || activeId === ZERO_UUID) {
    reasons.push(`Template '${templateName}' has no active version.`);
  }

  return {
    available: reasons.length === 0,
    template: found,
    reasons,
  };
}

/** Escape HTML special characters for safe interpolation in email HTML. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Build subject, plaintext body, and HTML body for a Coder workspace
 * lifecycle deprecation email, matching previous DREAM Lab lifecycle notices.
 */
export function buildDeprecationEmailContent(params: {
  endpoint: string;
  quarter: ParsedQuarter;
  nextQuarter: ParsedQuarter;
  noticeType: "initial" | "final";
  deletionDate: string;
  signOff: string;
  policiesUrl: string;
  fileTransferGuideUrl: string;
}): {
  subject: string;
  plaintextBody: string;
  htmlBody: string;
  workspacesUrl: string;
  newWorkspaceUrl: string;
} {
  const base = normalizeEndpoint(params.endpoint);
  const homeUrl = `${base}/`;
  const workspacesUrl = `${base}/workspaces`;
  const newWorkspaceUrl =
    `${base}/templates/${params.nextQuarter.quarter}/workspace`;
  const qLabel = params.quarter.label;
  const nextLabel = params.nextQuarter.label;
  const delDate = params.deletionDate.trim();
  const signOff = params.signOff.trim() || DEFAULT_SIGN_OFF;

  const escQ = escapeHtml(qLabel);
  const escNext = escapeHtml(nextLabel);
  const escDate = escapeHtml(delDate);
  const escSignOff = escapeHtml(signOff);
  const escHomeUrl = escapeHtml(homeUrl);
  const escWorkspacesUrl = escapeHtml(workspacesUrl);
  const escNewWsUrl = escapeHtml(newWorkspaceUrl);
  const escPoliciesUrl = escapeHtml(params.policiesUrl);
  const escGuideUrl = escapeHtml(params.fileTransferGuideUrl);

  if (params.noticeType === "final") {
    const subject = `Final Reminder: ${qLabel} Coder Workspace Lifecycle`;
    const plaintextBody = [
      "Hello Coder Workspace User:",
      "",
      `This is your final reminder: Your Coder Workspace (${workspacesUrl}) ` +
      `created during the ${qLabel} quarter will be deleted on ${delDate}. ` +
      "Please back up any workspace files you want to keep. Our file " +
      `transfer guide (${params.fileTransferGuideUrl}) includes tips on ` +
      "backing up your files and migrating projects between workspaces. " +
      `You may also create a new workspace for ${nextLabel} ` +
      `(${newWorkspaceUrl}) and transfer your files there.`,
      "",
      "You are receiving this email because you created a Coder Workspace " +
      `(${homeUrl}) during the ${qLabel} quarter. As described in our ` +
      `policies (${params.policiesUrl}), workspaces are automatically ` +
      "deleted at the end of each quarter.",
      "",
      "As always, please reach out if you have any questions!",
      "",
      "Best,",
      signOff,
    ].join("\n");

    const htmlBody = [
      '<div dir="ltr">',
      "<p>Hello Coder Workspace User:</p>",
      `<p>This is your final reminder: Your <a href="${escWorkspacesUrl}">` +
      `Coder Workspace</a> created during the ${escQ} quarter will be ` +
      `<strong>deleted on ${escDate}</strong>. Please back up any workspace ` +
      `files you want to keep. Our <a href="${escGuideUrl}">file transfer ` +
      "guide</a> includes tips on backing up your files and migrating " +
      `projects between workspaces. You may also <a href="${escNewWsUrl}">` +
      `create a new workspace for ${escNext}</a> and transfer your files ` +
      "there.</p>",
      "<p>You are receiving this email because you created a " +
      `<a href="${escHomeUrl}">Coder Workspace</a> during the ${escQ} ` +
      `quarter. As described in <a href="${escPoliciesUrl}">our policies` +
      "</a>, workspaces are automatically deleted at the end of each " +
      "quarter.</p>",
      "<p>As always, please reach out if you have any questions!</p>",
      `<p>Best,<br>${escSignOff}</p>`,
      "</div>",
    ].join("\n");

    return { subject, plaintextBody, htmlBody, workspacesUrl, newWorkspaceUrl };
  }

  const subject = `Coder Workspaces: ${qLabel} Workspace Lifecycle`;
  const plaintextBody = [
    "Hello Coder Workspace User:",
    "",
    "You are receiving this email because you created a Coder Workspace " +
    `(${workspacesUrl}) during the ${qLabel} quarter. As described in our ` +
    `policies (${params.policiesUrl}), workspaces are automatically deleted ` +
    "at the end of each quarter.",
    "",
    `All workspaces created during the ${qLabel} quarter will be deleted on ` +
    `${delDate}. Please back up any workspace files you want to keep. ` +
    `Refer to our file transfer guide (${params.fileTransferGuideUrl}) for ` +
    "tips on backing up your files or migrating projects between workspaces. " +
    `You may also create a new workspace for ${nextLabel} ` +
    `(${newWorkspaceUrl}) and transfer your files there.`,
    "",
    "As always, please reach out if you have any questions!",
    "",
    "Best,",
    signOff,
  ].join("\n");

  const htmlBody = [
    '<div dir="ltr">',
    "<p>Hello Coder Workspace User:</p>",
    "<p>You are receiving this email because you created a " +
    `<a href="${escWorkspacesUrl}">Coder Workspace</a> during the ${escQ} ` +
    `quarter. As described in <a href="${escPoliciesUrl}">our policies</a>, ` +
    "workspaces are automatically deleted at the end of each quarter.</p>",
    `<p><strong>All workspaces created during the ${escQ} quarter will be ` +
    `deleted on ${escDate}.</strong> Please back up any workspace files you ` +
    `want to keep. Refer to our <a href="${escGuideUrl}">file transfer ` +
    "guide</a> for tips on backing up your files or migrating projects " +
    `between workspaces. You may also <a href="${escNewWsUrl}">create a new ` +
    `workspace for ${escNext}</a> and transfer your files there.</p>`,
    "<p>As always, please reach out if you have any questions!</p>",
    `<p>Best,<br>${escSignOff}</p>`,
    "</div>",
  ].join("\n");

  return { subject, plaintextBody, htmlBody, workspacesUrl, newWorkspaceUrl };
}

async function runCoder(
  binary: string,
  args: string[],
  env: Record<string, string>,
): Promise<CommandOutput> {
  // swamp-quality-ignore deno-command: coder templates push requires the coder CLI
  const out = await new Deno.Command(binary, {
    args,
    stdout: "piped",
    stderr: "piped",
    env,
  }).output();
  return {
    success: out.success,
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

/** Behavior definition for authenticated Coder API and CLI administration. */
export const behavior = {
  type: "@ucsb-dreamlab/coder",
  version: "2026.12.18.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    whoami: {
      description: "Authenticated Coder user and server details",
      schema: z.object({
        endpoint: z.string(),
        id: z.string(),
        username: z.string(),
        email: z.string(),
        roles: z.array(z.string()),
        status: z.string(),
        loginType: z.string(),
        checkedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    template_push: {
      description: "Result of pushing a Coder template version",
      schema: z.object({
        endpoint: z.string(),
        templateName: z.string(),
        templateId: z.string().optional(),
        directory: z.string(),
        message: z.string().optional(),
        activate: z.boolean(),
        activeVersionId: z.string().optional(),
        activeVersionName: z.string().optional(),
        pushedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    template_settings: {
      description:
        "Updated metadata and schedule settings for a Coder template",
      schema: z.object({
        endpoint: z.string(),
        templateId: z.string(),
        templateName: z.string(),
        displayName: z.string(),
        description: z.string(),
        defaultTtlMs: z.number().int(),
        activityBumpMs: z.number().int(),
        updatedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    template_list: {
      description: "Templates configured on the Coder server",
      schema: z.object({
        endpoint: z.string(),
        count: z.number().int(),
        templates: z.array(TemplateItemSchema),
        listedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    quarter_transition: {
      description:
        "Validated quarter transition plan and next-quarter template availability",
      schema: z.object({
        endpoint: z.string(),
        quarter: z.string(),
        quarterLabel: z.string(),
        quarterCode: z.string(),
        deprecatedTemplates: z.array(z.string()),
        nextQuarter: z.string(),
        nextQuarterLabel: z.string(),
        nextQuarterCode: z.string(),
        nextQuarterTemplates: z.array(z.string()),
        nextTemplateAvailable: z.boolean(),
        availabilityReasons: z.array(z.string()),
        nextTemplateId: z.string().optional(),
        nextTemplateDisplayName: z.string().optional(),
        nextTemplateActiveVersionId: z.string().optional(),
        workspacesUrl: z.string(),
        newWorkspaceUrl: z.string(),
        checkedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deprecation_email: {
      description:
        "Composed Coder workspace lifecycle deprecation email ready for drafting",
      schema: z.object({
        endpoint: z.string(),
        quarter: z.string(),
        quarterLabel: z.string(),
        nextQuarter: z.string(),
        nextQuarterLabel: z.string(),
        noticeType: z.enum(["initial", "final"]),
        deletionDate: z.string(),
        deletionDateIso: z.string().optional(),
        deletionDateSource: z.enum(["input", "academic_calendar"]),
        to: z.array(z.string()),
        bcc: z.array(z.string()),
        recipientCount: z.number().int(),
        subject: z.string(),
        plaintextBody: z.string(),
        htmlBody: z.string(),
        workspacesUrl: z.string(),
        newWorkspaceUrl: z.string(),
        policiesUrl: z.string(),
        fileTransferGuideUrl: z.string(),
        composedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    user_list: {
      description: "Users registered on the Coder server",
      schema: z.object({
        endpoint: z.string(),
        count: z.number().int(),
        users: z.array(z.object({
          id: z.string(),
          username: z.string(),
          name: z.string(),
          email: z.string(),
          status: z.string(),
          roles: z.array(z.string()),
        })),
        listedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    workspace_list: {
      description: "Workspaces on the Coder server with owner details",
      schema: z.object({
        endpoint: z.string(),
        template: z.string().optional(),
        quarter: z.string().optional(),
        usedWithinDays: z.number().optional(),
        usedSince: z.string().optional(),
        count: z.number().int(),
        workspaces: z.array(WorkspaceItemSchema),
        listedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    workspace_email_list: {
      description: "Unique user emails for workspaces on the Coder server",
      schema: z.object({
        endpoint: z.string(),
        template: z.string().optional(),
        quarter: z.string().optional(),
        usedWithinDays: z.number().optional(),
        usedSince: z.string().optional(),
        workspaceCount: z.number().int(),
        count: z.number().int(),
        emails: z.array(z.string()),
        listedAt: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    whoami: {
      description: "Verify authentication against the Coder deployment",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: BehaviorContext,
      ) => {
        return await withCoderApiSession(
          context.globalArgs,
          async (session) => {
            const me = await coderApiGet<{
              id: string;
              username: string;
              email: string;
              roles?: Array<{ name: string }>;
              status: string;
              login_type: string;
            }>(session, "/api/v2/users/me");

            const handle = await context.writeResource("whoami", "whoami", {
              endpoint: session.endpoint,
              id: me.id,
              username: me.username,
              email: me.email,
              roles: (me.roles ?? []).map((r) => r.name),
              status: me.status,
              loginType: me.login_type,
              checkedAt: new Date().toISOString(),
            });
            return { dataHandles: [handle] };
          },
        );
      },
    },
    list_templates: {
      description: "List templates configured on the Coder server",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: BehaviorContext,
      ) => {
        return await withCoderApiSession(
          context.globalArgs,
          async (session) => {
            const templates = await fetchAllTemplates(session);

            const handle = await context.writeResource(
              "template_list",
              "templates",
              {
                endpoint: session.endpoint,
                count: templates.length,
                templates,
                listedAt: new Date().toISOString(),
              },
            );
            return { dataHandles: [handle] };
          },
        );
      },
    },
    check_quarter_transition: {
      description:
        "Resolve a deprecated quarter's successor template and verify it exists and is available on the Coder server",
      arguments: z.object({
        quarter: z.string().min(1).describe(
          "Deprecated quarter template name, e.g. 2026-fall.",
        ),
        nextQuarter: z.string().optional().describe(
          "Optional override for the next quarter template name (defaults to the chronological next quarter).",
        ),
        templates: z.array(TemplateItemSchema).optional().describe(
          "Pre-fetched templates from list_templates to avoid re-fetching.",
        ),
      }),
      execute: async (
        args: {
          quarter: string;
          nextQuarter?: string;
          templates?: TemplateItem[];
        },
        context: BehaviorContext,
      ) => {
        const current = parseQuarter(args.quarter);
        const nextOverride = args.nextQuarter?.trim();
        const next = nextOverride
          ? parseQuarter(nextOverride)
          : getNextQuarter(current);
        const endpoint = normalizeEndpoint(context.globalArgs.endpoint);

        const templates = args.templates ?? await withCoderApiSession(
          context.globalArgs,
          async (session) => await fetchAllTemplates(session),
        );

        const deprecatedTemplates = templates
          .filter((t) => matchesQuarterTemplate(t.name, current.quarter))
          .map((t) => t.name)
          .sort();
        const nextQuarterTemplates = templates
          .filter((t) => matchesQuarterTemplate(t.name, next.quarter))
          .map((t) => t.name)
          .sort();
        const availability = evaluateTemplateAvailability(
          templates,
          next.quarter,
          endpoint,
        );

        context.logger?.info(
          `Checked quarter transition ${current.quarter} -> ${next.quarter} ` +
            `on ${endpoint}: deprecatedTemplates=[${
              deprecatedTemplates.join(", ")
            }], ` +
            `nextTemplateAvailable=${availability.available}` +
            (availability.reasons.length > 0
              ? ` (${availability.reasons.join("; ")})`
              : ""),
        );

        const handle = await context.writeResource(
          "quarter_transition",
          `quarter-transition-${current.quarter}`,
          {
            endpoint,
            quarter: current.quarter,
            quarterLabel: current.label,
            quarterCode: current.ucsbQuarterCode,
            deprecatedTemplates,
            nextQuarter: next.quarter,
            nextQuarterLabel: next.label,
            nextQuarterCode: next.ucsbQuarterCode,
            nextQuarterTemplates,
            nextTemplateAvailable: availability.available,
            availabilityReasons: availability.reasons,
            nextTemplateId: availability.template?.id || undefined,
            nextTemplateDisplayName: availability.template?.displayName ||
              undefined,
            nextTemplateActiveVersionId:
              availability.template?.activeVersionId || undefined,
            workspacesUrl: `${endpoint}/workspaces`,
            newWorkspaceUrl: `${endpoint}/templates/${next.quarter}/workspace`,
            checkedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    compose_deprecation_email: {
      description:
        "Compose subject, plaintext body, and HTML body for a Coder workspace deprecation notice",
      arguments: z.object({
        quarter: z.string().min(1).describe(
          "Deprecated quarter template name, e.g. 2026-fall.",
        ),
        nextQuarter: z.string().optional().describe(
          "Optional override for the next quarter template name.",
        ),
        noticeType: z.enum(["initial", "final"]).default("initial").describe(
          "Notice style: 'initial' lifecycle announcement or 'final' reminder.",
        ),
        deletionDate: z.string().optional().describe(
          "Explicit deletion date text (e.g. 'Friday, January 8th'). When empty, computed as the first Friday after nextQuarterFirstDay.",
        ),
        nextQuarterFirstDay: z.string().nullable().optional().describe(
          "ISO date string for the next quarter's firstDayOfQuarter from ucsb-academic-calendar (used when deletionDate is omitted).",
        ),
        recipients: z.array(z.string().email()).describe(
          "User email addresses to place in BCC.",
        ),
        to: z.array(z.string().email()).default([DEFAULT_TO_RECIPIENT])
          .describe("Primary To recipient email address(es)."),
        signOff: z.string().default(DEFAULT_SIGN_OFF).describe(
          "Sign-off name placed after 'Best,'.",
        ),
        policiesUrl: z.string().url().default(DEFAULT_POLICIES_URL).describe(
          "Link to the DREAM Lab Coder workspace lifecycle policies.",
        ),
        fileTransferGuideUrl: z.string().url().default(
          DEFAULT_FILE_TRANSFER_GUIDE_URL,
        ).describe("Link to the DREAM Lab file transfer documentation."),
      }),
      execute: async (
        args: {
          quarter: string;
          nextQuarter?: string;
          noticeType: "initial" | "final";
          deletionDate?: string;
          nextQuarterFirstDay?: string | null;
          recipients: string[];
          to: string[];
          signOff: string;
          policiesUrl: string;
          fileTransferGuideUrl: string;
        },
        context: BehaviorContext,
      ) => {
        const current = parseQuarter(args.quarter);
        const nextOverride = args.nextQuarter?.trim();
        const next = nextOverride
          ? parseQuarter(nextOverride)
          : getNextQuarter(current);
        const endpoint = normalizeEndpoint(context.globalArgs.endpoint);

        const explicitDeletionDate = args.deletionDate?.trim() ?? "";
        let resolvedDeletionDate: string;
        let deletionDateIso: string | undefined;
        let deletionDateSource: "input" | "academic_calendar";

        if (explicitDeletionDate) {
          resolvedDeletionDate = explicitDeletionDate;
          deletionDateSource = "input";
        } else {
          const firstDay = args.nextQuarterFirstDay?.trim() ?? "";
          if (!firstDay) {
            throw new Error(
              `Could not determine default deletion date for ${next.label}: ` +
                `nextQuarterFirstDay was not provided (UCSB Academic ` +
                `Calendar may not have published ${next.ucsbQuarterCode}). ` +
                `Pass --input deletionDate='...' explicitly.`,
            );
          }
          const friday = computeFirstFridayAfter(firstDay);
          resolvedDeletionDate = friday.formatted;
          deletionDateIso = friday.isoDate;
          deletionDateSource = "academic_calendar";
        }

        // Deduplicate and sort BCC recipients case-insensitively.
        const uniqueByLower = new Map<string, string>();
        for (const addr of args.recipients) {
          const trimmed = addr.trim();
          if (!trimmed) continue;
          const key = trimmed.toLowerCase();
          if (!uniqueByLower.has(key)) {
            uniqueByLower.set(key, trimmed);
          }
        }
        const bcc = Array.from(uniqueByLower.values()).sort((a, b) =>
          a.toLowerCase().localeCompare(b.toLowerCase())
        );

        const content = buildDeprecationEmailContent({
          endpoint,
          quarter: current,
          nextQuarter: next,
          noticeType: args.noticeType,
          deletionDate: resolvedDeletionDate,
          signOff: args.signOff,
          policiesUrl: args.policiesUrl,
          fileTransferGuideUrl: args.fileTransferGuideUrl,
        });

        context.logger?.info(
          `Composed ${args.noticeType} deprecation email for ` +
            `${current.quarter} -> ${next.quarter} (deletionDate=` +
            `'${resolvedDeletionDate}', recipients=${bcc.length}).`,
        );

        const handle = await context.writeResource(
          "deprecation_email",
          `deprecation-email-${current.quarter}-${args.noticeType}`,
          {
            endpoint,
            quarter: current.quarter,
            quarterLabel: current.label,
            nextQuarter: next.quarter,
            nextQuarterLabel: next.label,
            noticeType: args.noticeType,
            deletionDate: resolvedDeletionDate,
            deletionDateIso,
            deletionDateSource,
            to: args.to,
            bcc,
            recipientCount: bcc.length,
            subject: content.subject,
            plaintextBody: content.plaintextBody,
            htmlBody: content.htmlBody,
            workspacesUrl: content.workspacesUrl,
            newWorkspaceUrl: content.newWorkspaceUrl,
            policiesUrl: args.policiesUrl,
            fileTransferGuideUrl: args.fileTransferGuideUrl,
            composedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    push_template: {
      description:
        "Push a Terraform template directory as a new Coder template version",
      arguments: z.object({
        templateName: z.string().min(1).describe(
          "Template name on the Coder server, e.g. 2027-winter-ai.",
        ),
        directory: z.string().min(1).describe(
          "Path to the Terraform template directory (supports ~/ expansion).",
        ),
        message: z.string().max(72).optional().describe(
          "Version message describing the changes (max 72 chars).",
        ),
        activate: z.boolean().default(true).describe(
          "Mark the newly pushed version active.",
        ),
        variables: z.record(z.string(), z.string()).optional().describe(
          "Non-sensitive Terraform variables passed via a 0600 temp file.",
        ),
        secretVariables: z.record(
          z.string(),
          z.string().meta({ sensitive: true }),
        ).optional().describe(
          "Sensitive Terraform variables from a vault passed via 0600 file.",
        ),
        skipUndeclaredVariables: z.boolean().default(false).describe(
          "Omit variables/secretVariables not declared in the template's .tf files.",
        ),
      }),
      execute: async (
        args: {
          templateName: string;
          directory: string;
          message?: string;
          activate: boolean;
          variables?: Record<string, string>;
          secretVariables?: Record<string, string>;
          skipUndeclaredVariables: boolean;
        },
        context: BehaviorContext,
      ) => {
        const resolvedDir = expandPath(args.directory);
        await validateTemplateDirectory(resolvedDir);
        const message = args.message?.trim() || undefined;

        const rawMergedVars: Record<string, string> = {
          ...(args.variables ?? {}),
          ...(args.secretVariables ?? {}),
        };
        let mergedVars = rawMergedVars;
        if (
          args.skipUndeclaredVariables &&
          Object.keys(rawMergedVars).length > 0
        ) {
          const declared = await readDeclaredTfVariables(resolvedDir);
          mergedVars = {};
          const skipped: string[] = [];
          for (const [key, value] of Object.entries(rawMergedVars)) {
            if (declared.has(key)) {
              mergedVars[key] = value;
            } else {
              skipped.push(key);
            }
          }
          if (skipped.length > 0) {
            context.logger?.info(
              `Skipping undeclared Terraform variable(s) for ` +
                `'${args.templateName}': ${skipped.join(", ")}.`,
            );
          }
        }

        return await withCoderSession(context.globalArgs, async (session) => {
          const pushArgs = [
            "templates",
            "push",
            args.templateName,
            "--directory",
            resolvedDir,
            "--yes",
            `--activate=${String(args.activate)}`,
          ];
          if (message) {
            pushArgs.push("--message", message);
          }

          // Write variables to a 0600 temp file (JSON is valid YAML) so
          // sensitive values never appear in argv.
          let varsFile: string | undefined;
          if (Object.keys(mergedVars).length > 0) {
            varsFile = await Deno.makeTempFile({
              prefix: "swamp-coder-vars-",
              suffix: ".yaml",
            });
            await Deno.chmod(varsFile, 0o600);
            await Deno.writeTextFile(varsFile, JSON.stringify(mergedVars));
            pushArgs.push("--variables-file", varsFile);
          }

          let pushOut: CommandOutput;
          try {
            pushOut = await runCoder(
              context.globalArgs.coderBinary,
              pushArgs,
              session.env,
            );
          } finally {
            if (varsFile) {
              await Deno.remove(varsFile).catch(() => {});
            }
          }

          if (!pushOut.success) {
            const detail = [pushOut.stderr.trim(), pushOut.stdout.trim()]
              .filter(Boolean)
              .join("\n");
            throw new Error(
              `Failed to push template '${args.templateName}' from ` +
                `'${resolvedDir}' (exit ${pushOut.code}): ${detail}`,
            );
          }

          let templateId: string | undefined;
          let activeVersionId: string | undefined;
          let activeVersionName: string | undefined;
          try {
            const raw = await coderApiGet<Array<Record<string, unknown>>>(
              session,
              "/api/v2/templates",
            );
            const match = raw.find((entry) => {
              const tpl = (entry.Template ?? entry) as Record<string, unknown>;
              return tpl.name === args.templateName;
            });
            const tpl = (match?.Template ?? match) as
              | Record<string, unknown>
              | undefined;
            if (tpl) {
              templateId = String(tpl.id ?? "") || undefined;
              activeVersionId = String(tpl.active_version_id ?? "") ||
                undefined;
              activeVersionName = String(tpl.active_version_name ?? "") ||
                undefined;
            }
            if (activeVersionId && !activeVersionName) {
              const ver = await coderApiGet<{ name?: string }>(
                session,
                `/api/v2/templateversions/${activeVersionId}`,
              );
              activeVersionName = ver.name || undefined;
            }
          } catch {
            // Post-push metadata lookup is best-effort; push already succeeded.
          }

          const versionLabel = activeVersionName ?? activeVersionId ??
            "unknown";
          context.logger?.info(
            `Pushed template '${args.templateName}' to ${session.endpoint} ` +
              `from '${resolvedDir}' (activate=${args.activate}, ` +
              `activeVersion=${versionLabel}).`,
          );

          const handle = await context.writeResource(
            "template_push",
            args.templateName,
            {
              endpoint: session.endpoint,
              templateName: args.templateName,
              templateId,
              directory: resolvedDir,
              message,
              activate: args.activate,
              activeVersionId,
              activeVersionName,
              pushedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [handle] };
        });
      },
    },
    update_template_settings: {
      description:
        "Update Coder template metadata and default autostop schedule settings",
      arguments: z.object({
        templateName: z.string().min(1).describe(
          "Template name on the Coder server, e.g. 2027-winter.",
        ),
        templateId: z.string().optional().describe(
          "Optional template UUID (resolved from templateName if omitted).",
        ),
        displayName: z.string().optional().describe(
          "Optional template display name in the Coder UI.",
        ),
        description: z.string().optional().describe(
          "Optional template description in the Coder UI.",
        ),
        defaultTtlHours: z.number().min(0).optional().describe(
          "Default autostop TTL in hours (0 disables default autostop).",
        ),
        activityBumpHours: z.number().min(0).optional().describe(
          "Activity bump duration in hours (0 disables activity bumping).",
        ),
      }),
      execute: async (
        args: {
          templateName: string;
          templateId?: string;
          displayName?: string;
          description?: string;
          defaultTtlHours?: number;
          activityBumpHours?: number;
        },
        context: BehaviorContext,
      ) => {
        const patch = buildTemplateMetaPatch({
          displayName: args.displayName,
          description: args.description,
          defaultTtlHours: args.defaultTtlHours,
          activityBumpHours: args.activityBumpHours,
        });

        return await withCoderApiSession(
          context.globalArgs,
          async (session) => {
            let templateId = args.templateId?.trim() || undefined;
            if (!templateId) {
              const raw = await coderApiGet<Array<Record<string, unknown>>>(
                session,
                "/api/v2/templates",
              );
              const match = raw.find((entry) => {
                const tpl = (entry.Template ?? entry) as Record<
                  string,
                  unknown
                >;
                return tpl.name === args.templateName;
              });
              const tpl = (match?.Template ?? match) as
                | Record<string, unknown>
                | undefined;
              templateId = String(tpl?.id ?? "") || undefined;
              if (!templateId) {
                throw new Error(
                  `Template '${args.templateName}' was not found on ` +
                    `${session.endpoint}.`,
                );
              }
            }

            const updated = await coderApiPatch<Record<string, unknown>>(
              session,
              `/api/v2/templates/${templateId}`,
              patch,
            );
            const result = {
              endpoint: session.endpoint,
              templateId: String(updated.id ?? templateId),
              templateName: String(updated.name ?? args.templateName),
              displayName: String(updated.display_name ?? ""),
              description: String(updated.description ?? ""),
              defaultTtlMs: Number(updated.default_ttl_ms ?? 0),
              activityBumpMs: Number(updated.activity_bump_ms ?? 0),
              updatedAt: new Date().toISOString(),
            };

            context.logger?.info(
              `Updated template '${result.templateName}' settings on ` +
                `${session.endpoint} (defaultTtlMs=${result.defaultTtlMs}, ` +
                `activityBumpMs=${result.activityBumpMs}).`,
            );

            const handle = await context.writeResource(
              "template_settings",
              `template-settings-${result.templateName}`,
              result,
            );
            return { dataHandles: [handle] };
          },
        );
      },
    },
    list_users: {
      description: "List users registered on the Coder server",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: BehaviorContext,
      ) => {
        return await withCoderApiSession(
          context.globalArgs,
          async (session) => {
            const users = await fetchAllUsers(session);
            const handle = await context.writeResource("user_list", "users", {
              endpoint: session.endpoint,
              count: users.length,
              users,
              listedAt: new Date().toISOString(),
            });
            return { dataHandles: [handle] };
          },
        );
      },
    },
    list_workspaces: {
      description:
        "List workspaces via the Coder REST API with template, owner, email, and usage timestamps",
      arguments: z.object({
        template: z.string().optional().describe(
          "Optional exact template name filter.",
        ),
        quarter: z.string().optional().describe(
          "Optional quarter filter (e.g. 2026-fall) matching the base template and any '<quarter>-*' variants.",
        ),
        usedWithinDays: z.number().positive().optional().describe(
          "Only include workspaces with lastUsedAt within the last N days.",
        ),
        usedSince: z.string().optional().describe(
          "Only include workspaces with lastUsedAt on or after this ISO-8601 timestamp.",
        ),
      }),
      execute: async (
        args: {
          template?: string;
          quarter?: string;
          usedWithinDays?: number;
          usedSince?: string;
        },
        context: BehaviorContext,
      ) => {
        const filter = args.template?.trim() || undefined;
        const quarterRaw = args.quarter?.trim() || undefined;
        if (filter && quarterRaw) {
          throw new Error("Provide either 'template' or 'quarter', not both.");
        }
        const quarterFilter = quarterRaw
          ? parseQuarter(quarterRaw).quarter
          : undefined;
        const usedSinceDate = resolveUsedSinceCutoff(args);
        return await withCoderApiSession(
          context.globalArgs,
          async (session) => {
            const workspaces = await fetchWorkspacesWithOwners(session, {
              template: filter,
              quarter: quarterFilter,
              usedSince: usedSinceDate,
            });
            const dataName = filter
              ? `workspaces-${filter}`
              : quarterFilter
              ? `workspaces-quarter-${quarterFilter}`
              : "workspaces";
            const handle = await context.writeResource(
              "workspace_list",
              dataName,
              {
                endpoint: session.endpoint,
                template: filter,
                quarter: quarterFilter,
                usedWithinDays: args.usedWithinDays,
                usedSince: usedSinceDate?.toISOString(),
                count: workspaces.length,
                workspaces,
                listedAt: new Date().toISOString(),
              },
            );
            return { dataHandles: [handle] };
          },
        );
      },
    },
    list_workspace_emails: {
      description:
        "List unique user emails for workspaces, optionally filtered by template, quarter, or recent usage",
      arguments: z.object({
        template: z.string().optional().describe(
          "Optional exact template name filter.",
        ),
        quarter: z.string().optional().describe(
          "Optional quarter filter (e.g. 2026-fall) matching the base template and any '<quarter>-*' variants.",
        ),
        usedWithinDays: z.number().positive().optional().describe(
          "Only include workspaces with lastUsedAt within the last N days.",
        ),
        usedSince: z.string().optional().describe(
          "Only include workspaces with lastUsedAt on or after this ISO-8601 timestamp.",
        ),
        workspaces: z.array(WorkspaceItemSchema).optional().describe(
          "Pre-fetched workspaces from list_workspaces to avoid re-fetching.",
        ),
      }),
      execute: async (
        args: {
          template?: string;
          quarter?: string;
          usedWithinDays?: number;
          usedSince?: string;
          workspaces?: WorkspaceItem[];
        },
        context: BehaviorContext,
      ) => {
        const filter = args.template?.trim() || undefined;
        const quarterRaw = args.quarter?.trim() || undefined;
        if (filter && quarterRaw) {
          throw new Error("Provide either 'template' or 'quarter', not both.");
        }
        const quarterFilter = quarterRaw
          ? parseQuarter(quarterRaw).quarter
          : undefined;
        const usedSinceDate = resolveUsedSinceCutoff(args);
        const endpoint = normalizeEndpoint(context.globalArgs.endpoint);

        // Reuse upstream workspace data when passed via workflow CEL; fall
        // back to fetching from the Coder API when invoked standalone.
        let workspaces: WorkspaceItem[];
        if (args.workspaces) {
          workspaces = filterWorkspaces(args.workspaces, {
            template: filter,
            quarter: quarterFilter,
            usedSince: usedSinceDate,
          });
        } else {
          workspaces = await withCoderApiSession(
            context.globalArgs,
            async (session) =>
              await fetchWorkspacesWithOwners(session, {
                template: filter,
                quarter: quarterFilter,
                usedSince: usedSinceDate,
              }),
          );
        }

        const emails = extractUniqueEmails(workspaces);

        const scopeParts = [
          filter
            ? `template '${filter}'`
            : quarterFilter
            ? `quarter '${quarterFilter}'`
            : "all templates",
        ];
        if (usedSinceDate) {
          scopeParts.push(`used since ${usedSinceDate.toISOString()}`);
        }
        context.logger?.info(
          `Found ${emails.length} unique user emails across ` +
            `${workspaces.length} workspaces (${scopeParts.join(", ")}).`,
        );

        const dataName = filter
          ? `workspace-emails-${filter}`
          : quarterFilter
          ? `workspace-emails-quarter-${quarterFilter}`
          : "workspace-emails";
        const handle = await context.writeResource(
          "workspace_email_list",
          dataName,
          {
            endpoint,
            template: filter,
            quarter: quarterFilter,
            usedWithinDays: args.usedWithinDays,
            usedSince: usedSinceDate?.toISOString(),
            workspaceCount: workspaces.length,
            count: emails.length,
            emails,
            listedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
