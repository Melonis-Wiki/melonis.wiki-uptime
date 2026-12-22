import assert from "node:assert/strict";
import test from "node:test";

import {
  HTTP_PROBES,
  runHttpProbe,
  TARGET_ORIGIN,
  validateDiscoveryResponse,
  validateFetchResponse,
  validateHealthResponse,
  validateKeyRequiredResponse,
  validateSearchResponse,
  validateWebsiteResponse,
} from "@/lib/probes";
import { SERVICE_IDS } from "@/lib/types";

test("HTTP probes target the production origins and paths", () => {
  assert.equal(TARGET_ORIGIN, "https://melonis.wiki");
  assert.deepEqual(
    HTTP_PROBES.map((probe) => `${probe.origin}${probe.path}`),
    [
      "https://melonis.wiki/",
      "https://melonis.wiki/api/search?q=melonis",
      "https://melonis.wiki/api/fetch?sections",
      "https://melonis.wiki/api/v2/me",
      "https://melonis.wiki/.well-known/openid-configuration",
      "https://melonis.wiki/api/health",
      "https://maps.melonis.wiki/",
    ],
  );
});

test("maps probe requests the production map site and validates its HTML", async () => {
  const probe = HTTP_PROBES.find((definition) => definition.serviceId === "maps");
  assert.ok(probe);
  const mapsFetch: typeof fetch = async (input, init) => {
    assert.equal(input, "https://maps.melonis.wiki/");
    assert.equal(new Headers(init?.headers).get("Accept"), "text/html");
    return new Response("<!doctype html><html><title>Melonis Maps — история спавна</title></html>");
  };

  const result = await runHttpProbe(probe, mapsFetch);
  assert.equal(result.serviceId, "maps");
  assert.equal(result.success, true);

  const failedResult = await runHttpProbe(probe, async () => new Response("up"));
  assert.equal(failedResult.success, false);
  assert.equal(failedResult.errorCode, "unexpected_body");
});

test("website validator requires a successful Melonis HTML document", async () => {
  assert.equal(
    await validateWebsiteResponse(
      new Response("<!doctype html><html><title>melonis.wiki</title></html>"),
    ),
    null,
  );
  assert.equal(
    await validateWebsiteResponse(new Response("up", { status: 200 })),
    "unexpected_body",
  );
  assert.equal(
    await validateWebsiteResponse(new Response("down", { status: 503 })),
    "http_status",
  );
});

test("search validator distinguishes malformed JSON and wrong contracts", async () => {
  assert.equal(
    await validateSearchResponse(
      Response.json({ results: [] }, { status: 200 }),
    ),
    null,
  );
  assert.equal(
    await validateSearchResponse(new Response("not-json", { status: 200 })),
    "invalid_json",
  );
  assert.equal(
    await validateSearchResponse(Response.json({ articles: [] })),
    "unexpected_body",
  );
});

test("fetch validator requires the sections success contract", async () => {
  assert.equal(
    await validateFetchResponse(
      Response.json({ ok: true, mode: "sections", sections: [] }),
    ),
    null,
  );
  assert.equal(
    await validateFetchResponse(
      Response.json({ ok: true, mode: "search", articles: [] }),
    ),
    "unexpected_body",
  );
  assert.equal(
    await validateFetchResponse(new Response("{}", { status: 500 })),
    "http_status",
  );
});

test("every monitored service has exactly one probe", () => {
  assert.deepEqual(
    HTTP_PROBES.map((probe) => probe.serviceId).sort(),
    [...SERVICE_IDS].sort(),
  );
});

test("keyless API probes accept only the documented refusal", async () => {
  const refusal = (status: number, code: string) =>
    Response.json({ ok: false, error: "…", code }, { status });
  for (const validate of [validateKeyRequiredResponse, validateFetchResponse]) {
    assert.equal(await validate(refusal(401, "INVALID_KEY")), null);
    assert.equal(await validate(refusal(429, "AUTH_THROTTLED")), null);
    assert.equal(await validate(refusal(401, "OTHER")), "unexpected_body");
    assert.equal(await validate(new Response("<html>", { status: 401 })), "invalid_json");
    assert.equal(await validate(refusal(503, "UNAVAILABLE")), "http_status");
  }
  assert.equal(
    await validateKeyRequiredResponse(Response.json({ ok: true })),
    "unexpected_body",
  );
});

test("a configured fetch key is sent and must be accepted", async () => {
  const probe = HTTP_PROBES.find((definition) => definition.serviceId === "fetch");
  assert.ok(probe);
  const previous = process.env.WIKI_FETCH_API_KEY;
  process.env.WIKI_FETCH_API_KEY = "mwk_test";
  try {
    const accepted = await runHttpProbe(probe, async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer mwk_test");
      return Response.json({ ok: true, mode: "sections", sections: [] });
    });
    assert.equal(accepted.success, true);

    const rejected = await runHttpProbe(probe, async () =>
      Response.json({ ok: false, code: "INACTIVE_KEY" }, { status: 401 }),
    );
    assert.equal(rejected.errorCode, "configuration");
  } finally {
    if (previous === undefined) delete process.env.WIKI_FETCH_API_KEY;
    else process.env.WIKI_FETCH_API_KEY = previous;
  }
});

test("sign-in validator requires the wiki's own OpenID configuration", async () => {
  const discovery = {
    issuer: "https://melonis.wiki",
    authorization_endpoint: "https://melonis.wiki/oauth/authorize",
    token_endpoint: "https://melonis.wiki/api/oauth/token",
  };
  assert.equal(await validateDiscoveryResponse(Response.json(discovery)), null);
  assert.equal(
    await validateDiscoveryResponse(
      Response.json({ ...discovery, issuer: "http://localhost:3000" }),
    ),
    "unexpected_body",
  );
  assert.equal(
    await validateDiscoveryResponse(
      Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
    ),
    "http_status",
  );
});

test("health validator follows the wiki readiness contract", async () => {
  assert.equal(await validateHealthResponse(Response.json({ ok: true })), null);
  assert.equal(
    await validateHealthResponse(Response.json({ ok: false }, { status: 503 })),
    "http_status",
  );
  assert.equal(await validateHealthResponse(Response.json({ ok: false })), "unexpected_body");
});

test("HTTP probe reports timeout without leaking the thrown error", async () => {
  const timeoutFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("private upstream detail");
        error.name = "AbortError";
        reject(error);
      });
    });

  const result = await runHttpProbe(HTTP_PROBES[0], timeoutFetch, 5);
  assert.equal(result.success, false);
  assert.equal(result.errorCode, "timeout");
  assert.deepEqual(Object.keys(result).sort(), [
    "errorCode",
    "latencyMs",
    "serviceId",
    "success",
  ]);
});
