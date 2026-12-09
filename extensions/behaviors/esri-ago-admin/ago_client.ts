/**
 * Shared OAuth 2.0 client_credentials authentication, ArcGIS REST API HTTP
 * helpers, and normalization utilities for ArcGIS Online admin behaviors.
 *
 * @module
 */

/** Default ArcGIS Online OAuth 2.0 token endpoint. */
export const DEFAULT_AGO_TOKEN_URL =
  "https://www.arcgis.com/sharing/rest/oauth2/token";

/** Logger interface provided on the Swamp behavior execution context. */
export interface BehaviorLogger {
  debug?: (msg: string, props?: Record<string, unknown>) => void;
  info: (msg: string, props?: Record<string, unknown>) => void;
  warning?: (msg: string, props?: Record<string, unknown>) => void;
  error?: (msg: string, props?: Record<string, unknown>) => void;
}

/** Minimal Swamp behavior execution context for ArcGIS Online behaviors. */
export interface BehaviorContext<TGlobalArgs> {
  globalArgs: TGlobalArgs;
  signal?: AbortSignal;
  logger?: BehaviorLogger;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** Options for obtaining an ArcGIS Online OAuth 2.0 app access token. */
export interface AgoTokenOptions {
  clientId: string;
  clientSecret: string;
  tokenUrl?: string;
  signal?: AbortSignal;
}

/** Result returned by the ArcGIS Online OAuth 2.0 token endpoint. */
export interface AgoAppToken {
  accessToken: string;
  expiresIn: number | null;
}

/** Options for issuing an authenticated POST request to a portal endpoint. */
export interface AgoPortalPostOptions {
  portalUrl: string;
  path: string;
  token: string;
  params?: Record<string, string>;
  operationLabel: string;
  signal?: AbortSignal;
}

/** Basic metadata resolved from `/sharing/rest/portals/self`. */
export interface AgoPortalInfo {
  portalId: string;
  portalName: string | null;
}

/** Strip trailing slashes from an ArcGIS Online portal base URL. */
export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Type guard for plain JSON object records. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Coerce an unknown value into a trimmed non-empty string or null. */
export function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === "string" ? value.trim() : String(value).trim();
  return s === "" ? null : s;
}

/** Coerce an unknown value into a finite integer or null. */
export function asNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

/** Coerce an unknown value into a finite number or null. */
export function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Coerce an unknown value into a boolean or null. */
export function asNullableBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return null;
}

/** Coerce an unknown array into trimmed non-empty strings. */
export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asNullableString(item))
    .filter((item): item is string => item !== null);
}

/**
 * Format an ArcGIS REST API error object (`{ code, message, details }`) into a
 * concise, actionable message.
 */
function formatArcGisError(
  operationLabel: string,
  errorObj: Record<string, unknown>,
): string {
  const code = asNullableInt(errorObj.code);
  const message = asNullableString(errorObj.message) ?? "Unknown ArcGIS error";
  const details = asStringArray(errorObj.details);
  const detailSuffix = details.length > 0 ? ` (${details.join("; ")})` : "";

  if (code === 401 || code === 403 || code === 498 || code === 499) {
    return (
      `${operationLabel} unauthorized (ArcGIS code ${code}): ${message}` +
      `${detailSuffix}. Verify OAuth credentials and assigned privileges ` +
      `(such as portal:admin:viewUsers).`
    );
  }
  if (code === 404) {
    return (
      `${operationLabel} not found (ArcGIS code 404): ` +
      `${message}${detailSuffix}`
    );
  }
  if (code === 429) {
    return (
      `${operationLabel} rate limited (ArcGIS code 429): ` +
      `${message}${detailSuffix}`
    );
  }
  const codeLabel = code !== null ? ` (ArcGIS code ${code})` : "";
  return `${operationLabel} failed${codeLabel}: ${message}${detailSuffix}`;
}

/**
 * Parse a JSON response from an ArcGIS REST endpoint and throw descriptive
 * errors for HTTP failures, invalid JSON, and in-body ArcGIS error payloads.
 */
async function parseArcGisJsonResponse(
  res: Response,
  operationLabel: string,
): Promise<Record<string, unknown>> {
  if (!res.ok) {
    const rawBody = await res.text().catch(() => "");
    const summary = rawBody.trim().slice(0, 300);
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `${operationLabel} unauthorized (HTTP ${res.status}): ` +
          "check OAuth clientId, clientSecret, and assigned privileges" +
          (summary ? ` (${summary})` : ""),
      );
    }
    if (res.status === 404) {
      throw new Error(
        `${operationLabel} returned not found (HTTP 404)` +
          (summary ? `: ${summary}` : ""),
      );
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get("retry-after");
      const retryHint = retryAfter ? ` (Retry-After: ${retryAfter})` : "";
      throw new Error(
        `${operationLabel} rate limited (HTTP 429)${retryHint}` +
          (summary ? `: ${summary}` : ""),
      );
    }
    const kind = res.status >= 500 ? "server error" : "request failed";
    throw new Error(
      `${operationLabel} ${kind} (HTTP ${res.status})` +
        (summary ? `: ${summary}` : ""),
    );
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${operationLabel} returned invalid JSON: ${detail}`);
  }

  if (!isRecord(parsed)) {
    throw new Error(`${operationLabel} returned a non-object JSON payload.`);
  }

  if (isRecord(parsed.error)) {
    throw new Error(formatArcGisError(operationLabel, parsed.error));
  }

  return parsed;
}

/**
 * Exchange an ArcGIS Online OAuth 2.0 `client_id` and `client_secret` for a
 * short-lived app access token using the `client_credentials` grant.
 */
export async function fetchAgoAppToken(
  options: AgoTokenOptions,
): Promise<AgoAppToken> {
  const tokenUrl = options.tokenUrl ?? DEFAULT_AGO_TOKEN_URL;
  const operationLabel = "ArcGIS OAuth2 token exchange";
  const clientId = options.clientId.trim();
  const clientSecret = options.clientSecret.trim();
  if (!clientId || !clientSecret) {
    throw new Error(
      `${operationLabel} requires non-empty clientId and clientSecret.`,
    );
  }

  let res: Response;
  try {
    res = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
        f: "json",
      }),
      signal: options.signal,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Network error during ${operationLabel}: ${detail}`);
  }

  const body = await parseArcGisJsonResponse(res, operationLabel);
  const accessToken = asNullableString(body.access_token);
  if (!accessToken) {
    throw new Error(
      `${operationLabel} succeeded but response did not include access_token.`,
    );
  }

  return {
    accessToken,
    expiresIn: asNullableInt(body.expires_in),
  };
}

/**
 * Issue a form-encoded POST request to an ArcGIS Online Portal REST endpoint,
 * keeping the access token in the request body rather than the URL.
 */
export async function agoPortalPost(
  options: AgoPortalPostOptions,
): Promise<Record<string, unknown>> {
  const base = normalizeBaseUrl(options.portalUrl);
  const cleanPath = options.path.replace(/^\/+/, "");
  const url = `${base}/sharing/rest/${cleanPath}`;

  const form = new URLSearchParams();
  if (options.params) {
    for (const [key, value] of Object.entries(options.params)) {
      form.set(key, value);
    }
  }
  form.set("f", "json");
  form.set("token", options.token);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form,
      signal: options.signal,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Network error calling ${options.operationLabel}: ${detail}`,
    );
  }

  return await parseArcGisJsonResponse(res, options.operationLabel);
}

/**
 * Resolve the organization's portal ID and display name via
 * `/sharing/rest/portals/self`.
 */
export async function resolvePortalInfo(options: {
  portalUrl: string;
  token: string;
  signal?: AbortSignal;
}): Promise<AgoPortalInfo> {
  const self = await agoPortalPost({
    portalUrl: options.portalUrl,
    path: "portals/self",
    token: options.token,
    operationLabel: "ArcGIS Portal self lookup",
    signal: options.signal,
  });

  const portalId = asNullableString(self.id);
  if (!portalId) {
    throw new Error(
      "ArcGIS Portal self lookup did not return an organization portal id. " +
        "Verify portalUrl points to your organization portal.",
    );
  }

  return {
    portalId,
    portalName: asNullableString(self.name),
  };
}
