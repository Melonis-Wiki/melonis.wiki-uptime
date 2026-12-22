import type { ProbeErrorCode, ProbeResult, ServiceId } from "./types.js";

export const TARGET_ORIGIN = "https://melonis.wiki";
export const MAPS_ORIGIN = "https://maps.melonis.wiki";
export const PROBE_TIMEOUT_MS = 10_000;

type HttpProbeDefinition = {
  serviceId: ServiceId;
  origin: string;
  path: string;
  accept: string;
  /** Environment variable holding an optional Bearer key for a deeper check. */
  bearerEnv?: string;
  validate: (response: Response, keyed: boolean) => Promise<ProbeErrorCode | null>;
};

export const HTTP_PROBES: readonly HttpProbeDefinition[] = [
  {
    serviceId: "website",
    origin: TARGET_ORIGIN,
    path: "/",
    accept: "text/html",
    validate: validateWebsiteResponse,
  },
  {
    serviceId: "search",
    origin: TARGET_ORIGIN,
    path: "/api/search?q=melonis",
    accept: "application/json",
    validate: validateSearchResponse,
  },
  {
    serviceId: "fetch",
    origin: TARGET_ORIGIN,
    path: "/api/fetch?sections",
    accept: "application/json",
    bearerEnv: "WIKI_FETCH_API_KEY",
    validate: validateFetchResponse,
  },
  {
    serviceId: "api-v2",
    origin: TARGET_ORIGIN,
    path: "/api/v2/me",
    accept: "application/json",
    validate: validateKeyRequiredResponse,
  },
  {
    serviceId: "oauth",
    origin: TARGET_ORIGIN,
    path: "/.well-known/openid-configuration",
    accept: "application/json",
    validate: validateDiscoveryResponse,
  },
  {
    serviceId: "database",
    origin: TARGET_ORIGIN,
    path: "/api/health",
    accept: "application/json",
    validate: validateHealthResponse,
  },
  {
    serviceId: "maps",
    origin: MAPS_ORIGIN,
    path: "/",
    accept: "text/html",
    validate: validateWebsiteResponse,
  },
] as const;

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

export async function validateWebsiteResponse(
  response: Response,
): Promise<ProbeErrorCode | null> {
  if (!response.ok) return "http_status";
  const body = await response.text();
  if (!/<html(?:\s|>)/i.test(body) || !/melonis(?:\.wiki)?/i.test(body)) {
    return "unexpected_body";
  }
  return null;
}

export async function validateSearchResponse(
  response: Response,
): Promise<ProbeErrorCode | null> {
  if (!response.ok) return "http_status";
  const body = await readJson(response);
  if (body === undefined) return "invalid_json";
  if (
    typeof body !== "object" ||
    body === null ||
    !("results" in body) ||
    !Array.isArray(body.results)
  ) {
    return "unexpected_body";
  }
  return null;
}

/**
 * The keyed APIs answer a request without a key with a documented JSON refusal.
 * The wiki opens a database transaction before refusing, so this answer shows
 * that the route and its database connection work. A throttled address gets 429
 * from the same handler.
 */
export async function validateKeyRequiredResponse(
  response: Response,
): Promise<ProbeErrorCode | null> {
  if (response.status !== 401 && response.status !== 429) {
    return response.ok ? "unexpected_body" : "http_status";
  }
  const body = await readJson(response);
  if (body === undefined) return "invalid_json";
  const expectedCode = response.status === 401 ? "INVALID_KEY" : "AUTH_THROTTLED";
  if (
    typeof body !== "object" ||
    body === null ||
    !("ok" in body) ||
    body.ok !== false ||
    !("code" in body) ||
    body.code !== expectedCode
  ) {
    return "unexpected_body";
  }
  return null;
}

export async function validateFetchResponse(
  response: Response,
  keyed = false,
): Promise<ProbeErrorCode | null> {
  if (keyed && (response.status === 401 || response.status === 403)) {
    return "configuration";
  }
  if (!keyed && (response.status === 401 || response.status === 429)) {
    return validateKeyRequiredResponse(response);
  }
  if (!response.ok) return "http_status";
  const body = await readJson(response);
  if (body === undefined) return "invalid_json";
  if (
    typeof body !== "object" ||
    body === null ||
    !("ok" in body) ||
    body.ok !== true ||
    !("mode" in body) ||
    body.mode !== "sections" ||
    !("sections" in body) ||
    !Array.isArray(body.sections)
  ) {
    return "unexpected_body";
  }
  return null;
}

/** Sign-in is switched off with a 503 when the wiki has no OAuth configuration. */
export async function validateDiscoveryResponse(
  response: Response,
): Promise<ProbeErrorCode | null> {
  if (!response.ok) return "http_status";
  const body = await readJson(response);
  if (body === undefined) return "invalid_json";
  if (
    typeof body !== "object" ||
    body === null ||
    !("issuer" in body) ||
    body.issuer !== TARGET_ORIGIN ||
    !("authorization_endpoint" in body) ||
    typeof body.authorization_endpoint !== "string" ||
    !("token_endpoint" in body) ||
    typeof body.token_endpoint !== "string"
  ) {
    return "unexpected_body";
  }
  return null;
}

/** The wiki's readiness check: MySQL answers and the upload volume is writable. */
export async function validateHealthResponse(
  response: Response,
): Promise<ProbeErrorCode | null> {
  if (!response.ok) return "http_status";
  const body = await readJson(response);
  if (body === undefined) return "invalid_json";
  if (typeof body !== "object" || body === null || !("ok" in body) || body.ok !== true) {
    return "unexpected_body";
  }
  return null;
}

export async function runHttpProbe(
  definition: HttpProbeDefinition,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  const startedAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const bearer = definition.bearerEnv ? process.env[definition.bearerEnv]?.trim() : undefined;
  try {
    const response = await fetchImpl(`${definition.origin}${definition.path}`, {
      method: "GET",
      redirect: "follow",
      cache: "no-store",
      headers: {
        Accept: definition.accept,
        "User-Agent": "MelonisUptime/1.0 (+https://melonis.wiki)",
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      signal: controller.signal,
    });
    const errorCode = await definition.validate(response, Boolean(bearer));
    return {
      serviceId: definition.serviceId,
      success: errorCode === null,
      latencyMs: elapsedMs(startedAt),
      ...(errorCode ? { errorCode } : {}),
    };
  } catch (error) {
    const timedOut =
      controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError");
    return {
      serviceId: definition.serviceId,
      success: false,
      latencyMs: elapsedMs(startedAt),
      errorCode: timedOut ? "timeout" : "network",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runAllProbes(): Promise<ProbeResult[]> {
  return Promise.all(HTTP_PROBES.map((definition) => runHttpProbe(definition)));
}
