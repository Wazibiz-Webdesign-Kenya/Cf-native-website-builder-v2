// A Site Address must serve every file with its type: with `nosniff` and no
// Content-Type a browser shows the page as source text (live, 2026-12-01).

import { afterEach, describe, expect, it, vi } from "vitest";
import { env as providedEnv } from "cloudflare:test";
import type { Env } from "../src/env.d";
import { contentTypeForPath } from "../src/lib/content-type";
import { withSiteContentType } from "../src/site-gateway/gateway";
import { uploadAssets } from "../src/lib/publish";

const env = providedEnv as unknown as Env;

afterEach(() => vi.unstubAllGlobals());

describe("contentTypeForPath", () => {
  it.each([
    ["/", "text/html; charset=utf-8"],
    ["/about", "text/html; charset=utf-8"],
    ["contact.html", "text/html; charset=utf-8"],
    ["/site.css", "text/css; charset=utf-8"],
    ["/site.js", "text/javascript; charset=utf-8"],
    ["/assets/images/home-hero.webp", "image/webp"],
    ["/robots.txt", "text/plain; charset=utf-8"],
    ["/sitemap.xml", "application/xml; charset=utf-8"],
  ])("types %s", (path, type) => {
    expect(contentTypeForPath(path)).toBe(type);
  });

  it("guesses nothing for an unknown extension", () => {
    expect(contentTypeForPath("/file.exe")).toBeNull();
    expect(contentTypeForPath("/file.constructor")).toBeNull();
  });
});

describe("the gateway", () => {
  it("adds the type only when the origin sent none", () => {
    const untyped = new Headers();
    withSiteContentType(untyped, "/site.css");
    expect(untyped.get("content-type")).toBe("text/css; charset=utf-8");

    const typed = new Headers({ "content-type": "text/plain" });
    withSiteContentType(typed, "/site.css");
    expect(typed.get("content-type")).toBe("text/plain");
  });
});

describe("uploadAssets", () => {
  it("uploads every file as a typed part", async () => {
    const parts: Array<{ type: string }> = [];
    let hashes: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("assets-upload-session")) {
          const manifest = (JSON.parse(String(init!.body)) as { manifest: Record<string, { hash: string }> }).manifest;
          hashes = Object.values(manifest).map((entry) => entry.hash);
          return Response.json({ success: true, result: { jwt: "session", buckets: [hashes] } });
        }
        const form = init!.body as FormData;
        for (const hash of hashes) {
          const part = form.get(hash) as unknown as Blob;
          parts.push({ type: part.type });
        }
        return Response.json({ success: true, result: { jwt: "done" } });
      })
    );
    await uploadAssets(
      { ...env, CF_ACCOUNT_ID: "account", CF_DEPLOY_API_TOKEN: "token" } as Env,
      "b-test-v1",
      new Map<string, string>([
        ["index.html", "<h1>a</h1>"],
        ["site.css", "h1{}"],
      ])
    );
    expect(parts.map((part) => part.type).sort()).toEqual(["text/css; charset=utf-8", "text/html; charset=utf-8"]);
  });
});
