/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import wranglerConfig from "../wrangler.jsonc?raw";
import { handleRequest, type FetcherFunction } from "../src/worker";

function env(overrides: Record<string, unknown> = {}) {
  return {
    ENVIRONMENT: "staging",
    RELEASE_API_BASE_URL: "https://staging-api.falleaf.cc.cd",
    CANONICAL_ORIGIN: "https://staging.falleaf.cc.cd",
    WINDOWS_RELEASE_TRUST: "unsigned",
    WEB_ANALYTICS_TOKEN: "",
    ASSETS: {
      fetch: async () => new Response("<!doctype html><body><script type=\"application/ld+json\">{}</script>site</body>", { headers: { "content-type": "text/html; charset=utf-8" } })
    },
    ...overrides
  } as never;
}

function upstream(payload: unknown, status = 200): FetcherFunction {
  return async () => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

describe("site release gateway", () => {
  it("routes the staging hostname to its own environment ahead of the dashboard wildcard", async () => {
    const config = JSON.parse(wranglerConfig);
    const staging = config.env.staging;
    const hostname = new URL(staging.vars.CANONICAL_ORIGIN).hostname;
    // A Custom Domain alone loses to the production Dashboard's *.falleaf.cc.cd/* route.
    expect(staging.routes).toContainEqual({ pattern: `${hostname}/*`, zone_name: "falleaf.cc.cd" });
    const response = await handleRequest(new Request(`https://${hostname}/`), env(staging.vars), upstream({ ok: true, available: false }));
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(staging.vars.RELEASE_API_BASE_URL).toBe("https://staging-api.falleaf.cc.cd");
  });

  it("returns only the public stable release fields", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/api/releases/latest"), env(), upstream({
      ok: true,
      available: true,
      release: {
        version: "1.2.3",
        notes: "修复与优化",
        fileSize: 123456,
        publishedAt: "2026-07-28T10:00:00.000Z",
        installerUrl: "https://staging-api.falleaf.cc.cd/v1/releases/files/releases%2Fstable%2Fsetup.exe",
        sha512: "secret-hash",
        signature: "secret-signature"
      }
    }));
    expect(response.status).toBe(200);
    const payload = await response.json() as Record<string, any>;
    expect(payload.available).toBe(true);
    expect(payload.release.downloadUrl).toBe("/download/windows");
    expect(payload.release.windowsCodeSigned).toBe(false);
    expect(payload.release.sha512).toBeUndefined();
    expect(payload.release.signature).toBeUndefined();
  });

  it("returns metadata headers without a body for HEAD", async () => {
    const payload = {
      ok: true,
      available: true,
      release: {
        version: "1.2.3",
        fileSize: 123456,
        publishedAt: "2026-07-28T10:00:00.000Z",
        installerUrl: "https://staging-api.falleaf.cc.cd/v1/releases/files/releases%2Fstable%2Fsetup.exe"
      }
    };
    const getResponse = await handleRequest(new Request("https://staging.falleaf.cc.cd/api/releases/latest"), env(), upstream(payload));
    const headResponse = await handleRequest(new Request("https://staging.falleaf.cc.cd/api/releases/latest", { method: "HEAD" }), env(), upstream(payload));
    expect(headResponse.status).toBe(getResponse.status);
    expect(headResponse.headers.get("content-type")).toBe(getResponse.headers.get("content-type"));
    expect(headResponse.headers.get("cache-control")).toBe(getResponse.headers.get("cache-control"));
    expect(await headResponse.text()).toBe("");
  });

  it("reports a signed release only when the deployment trust mode says signed", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/api/releases/latest"), env({ WINDOWS_RELEASE_TRUST: "signed" }), upstream({
      ok: true,
      available: true,
      release: {
        version: "1.2.3",
        fileSize: 123456,
        publishedAt: "2026-07-28T10:00:00.000Z",
        installerUrl: "https://staging-api.falleaf.cc.cd/v1/releases/files/releases%2Fstable%2Fsetup.exe"
      }
    }));
    const payload = await response.json() as Record<string, any>;
    expect(payload.release.windowsCodeSigned).toBe(true);
  });

  it("uses the coming-soon state when stable has not been published", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/api/releases/latest"), env(), upstream({ ok: true, available: false }));
    expect(await response.json()).toMatchObject({ ok: true, available: false, status: "coming-soon" });
  });

  it("distinguishes an upstream failure from no published version", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/api/releases/latest"), env(), upstream({ ok: false }, 500));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, status: "unavailable" });
  });

  it("treats malformed upstream JSON as a service failure", async () => {
    const response = await handleRequest(
      new Request("https://staging.falleaf.cc.cd/api/releases/latest"),
      env(),
      async () => new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } })
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, status: "unavailable" });
  });

  it("attaches a bounded timeout signal to the release request", async () => {
    let signal: AbortSignal | null = null;
    const response = await handleRequest(
      new Request("https://staging.falleaf.cc.cd/api/releases/latest"),
      env(),
      async (_input, init) => {
        signal = init?.signal as AbortSignal;
        throw new DOMException("Timed out", "AbortError");
      }
    );
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(response.status).toBe(503);
  });

  it("rejects an installer URL outside the configured release origin", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/api/releases/latest"), env(), upstream({
      ok: true,
      available: true,
      release: { version: "1.0.0", fileSize: 1, publishedAt: "2026-07-28T10:00:00.000Z", installerUrl: "https://example.com/setup.exe" }
    }));
    expect(response.status).toBe(503);
  });

  it("redirects a valid download to the existing release service", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/download/windows"), env(), upstream({
      ok: true,
      available: true,
      release: { version: "1.0.0", fileSize: 1, publishedAt: "2026-07-28T10:00:00.000Z", installerUrl: "https://staging-api.falleaf.cc.cd/v1/releases/files/releases%2Fstable%2Fsetup.exe" }
    }));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("staging-api.falleaf.cc.cd/v1/releases/files/");
  });

  it("supports HEAD checks on the public download route", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/download/windows", { method: "HEAD" }), env(), upstream({
      ok: true,
      available: true,
      release: { version: "1.0.0", fileSize: 1, publishedAt: "2026-07-28T10:00:00.000Z", installerUrl: "https://staging-api.falleaf.cc.cd/v1/releases/files/releases%2Fstable%2Fsetup.exe" }
    }));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/v1/releases/files/");
  });

  it("redirects an unavailable download back to the branded section", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/download/windows"), env(), upstream({ ok: true, available: false }));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("download=coming-soon");
  });

  it("redirects www to the canonical root domain without dropping the path", async () => {
    const response = await handleRequest(new Request("https://www.falleaf.cc.cd/path?q=1"), env({
      ENVIRONMENT: "production",
      RELEASE_API_BASE_URL: "https://api.falleaf.cc.cd",
      CANONICAL_ORIGIN: "https://falleaf.cc.cd"
    }), upstream({ ok: true, available: false }));
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://falleaf.cc.cd/path?q=1");
  });

  it("sets noindex and security headers on staging assets", async () => {
    const response = await handleRequest(new Request("https://staging.falleaf.cc.cd/"), env(), upstream({ ok: true, available: false }));
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const policy = response.headers.get("content-security-policy") || "";
    expect(policy).toContain("frame-ancestors 'none'");
    const nonce = policy.match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(await response.text()).toContain(`nonce="${nonce}"`);
    expect(response.headers.get("cache-control")).toContain("must-revalidate");
    expect(response.headers.get("content-type")).toContain("charset=utf-8");
  });

  it("uses a fresh CSP nonce for each HTML response", async () => {
    const first = await handleRequest(new Request("https://staging.falleaf.cc.cd/"), env(), upstream({ ok: true, available: false }));
    const second = await handleRequest(new Request("https://staging.falleaf.cc.cd/"), env(), upstream({ ok: true, available: false }));
    expect(first.headers.get("content-security-policy")).not.toBe(second.headers.get("content-security-policy"));
  });

  it("injects analytics only for a validated Cloudflare token", async () => {
    const valid = await handleRequest(new Request("https://falleaf.cc.cd/"), env({
      ENVIRONMENT: "production",
      RELEASE_API_BASE_URL: "https://api.falleaf.cc.cd",
      CANONICAL_ORIGIN: "https://falleaf.cc.cd",
      WEB_ANALYTICS_TOKEN: "valid_token-123"
    }), upstream({ ok: true, available: false }));
    expect(await valid.text()).toContain("static.cloudflareinsights.com/beacon.min.js");

    const invalid = await handleRequest(new Request("https://falleaf.cc.cd/"), env({
      ENVIRONMENT: "production",
      RELEASE_API_BASE_URL: "https://api.falleaf.cc.cd",
      CANONICAL_ORIGIN: "https://falleaf.cc.cd",
      WEB_ANALYTICS_TOKEN: "bad' token"
    }), upstream({ ok: true, available: false }));
    expect(await invalid.text()).not.toContain("static.cloudflareinsights.com/beacon.min.js");
  });
});
