/**
 * Shared HTTP client, runtime types, and normalization helpers for UCSB Campus
 * API behaviors.
 *
 * @module
 */

/** Logger interface provided on the Swamp behavior execution context. */
export interface BehaviorLogger {
  info: (msg: string, props?: Record<string, unknown>) => void;
  warning?: (msg: string, props?: Record<string, unknown>) => void;
  error?: (msg: string, props?: Record<string, unknown>) => void;
}

/** Minimal Swamp behavior execution context used by UCSB API behaviors. */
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

/** Options for issuing an authenticated GET request to a UCSB API. */
export interface UcsbGetOptions {
  apiLabel: string;
  apiKey: string;
  apiVersion?: string;
  url: string;
  pathLabel?: string;
  signal?: AbortSignal;
}

/** Strip trailing slashes from a base URL. */
export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Type guard for plain JSON object records. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Issue a GET request against a UCSB Campus API and parse JSON output. */
export async function ucsbApiGet(options: UcsbGetOptions): Promise<unknown> {
  const { apiLabel, apiKey, apiVersion, url, pathLabel, signal } = options;
  const targetLabel = pathLabel ? `GET ${pathLabel}` : "GET";

  const headers: Record<string, string> = {
    "ucsb-api-key": apiKey,
    Accept: "application/json",
  };
  if (apiVersion) {
    headers["ucsb-api-version"] = apiVersion;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers,
      signal,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Network error calling ${apiLabel} ${targetLabel}: ${detail}`,
    );
  }

  if (!res.ok) {
    const rawBody = await res.text().catch(() => "");
    const summary = rawBody.trim().slice(0, 300);
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `${apiLabel} ${targetLabel} unauthorized (HTTP ${res.status}): ` +
          "check UCSB_API_KEY and API subscription" +
          (summary ? ` (${summary})` : ""),
      );
    }
    if (res.status === 404) {
      throw new Error(
        `${apiLabel} ${targetLabel} returned not found (HTTP 404)` +
          (summary ? `: ${summary}` : ""),
      );
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get("retry-after");
      const retryHint = retryAfter ? ` (Retry-After: ${retryAfter})` : "";
      throw new Error(
        `${apiLabel} ${targetLabel} rate limited (HTTP 429)${retryHint}` +
          (summary ? `: ${summary}` : ""),
      );
    }
    const kind = res.status >= 500 ? "server error" : "request failed";
    throw new Error(
      `${apiLabel} ${targetLabel} ${kind} (HTTP ${res.status})` +
        (summary ? `: ${summary}` : ""),
    );
  }

  try {
    return await res.json();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${apiLabel} ${targetLabel} returned invalid JSON: ${detail}`,
    );
  }
}
