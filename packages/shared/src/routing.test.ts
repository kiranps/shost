import { describe, expect, test } from "bun:test";
import { isValidProjectName, newVersionTag } from "./names.ts";
import {
  fileCandidates,
  matchHeaders,
  matchRedirect,
  matchRewrite,
  parseRoutingConfig,
  safeRequestPath,
} from "./routing.ts";

describe("project names", () => {
  test("accepts DNS-safe names", () => {
    expect(isValidProjectName("demo")).toBe(true);
    expect(isValidProjectName("my-app-2")).toBe(true);
  });

  test("rejects unsafe names", () => {
    expect(isValidProjectName("Demo")).toBe(false);
    expect(isValidProjectName("my_app")).toBe(false);
    expect(isValidProjectName("a.b")).toBe(false);
    expect(isValidProjectName("")).toBe(false);
    expect(isValidProjectName("a".repeat(64))).toBe(false);
  });

  test("version tags are DNS-safe", () => {
    expect(isValidProjectName(newVersionTag(0))).toBe(true);
  });
});

describe("routing", () => {
  const config = parseRoutingConfig({
    redirects: [
      { source: "/old/**", destination: "/new/:splat", type: 302 },
      { source: "/legacy", destination: "https://example.com/x" },
    ],
    rewrites: [{ source: "/app/**", destination: "/index.html" }],
    headers: [
      { source: "**/*.js", headers: [{ key: "Cache-Control", value: "public, max-age=60" }] },
      { source: "/**", headers: [{ key: "X-Frame-Options", value: "DENY" }] },
    ],
  });

  test("matches splat redirects and keeps query", () => {
    expect(matchRedirect(config, "/old/a/b", "?x=1")).toEqual({
      status: 302,
      location: "/new/a/b?x=1",
    });
  });

  test("matches exact redirects", () => {
    expect(matchRedirect(config, "/legacy", "")?.location).toBe("https://example.com/x");
  });

  test("returns null without a redirect", () => {
    expect(matchRedirect(config, "/missing")).toBeNull();
  });

  test("rewrites SPA routes", () => {
    expect(matchRewrite(config, "/app/users/1")).toBe("/index.html");
    expect(matchRewrite(config, "/other")).toBeNull();
  });

  test("collects headers from all matching rules", () => {
    expect(matchHeaders(config, "/app/main.js")).toEqual({
      "Cache-Control": "public, max-age=60",
      "X-Frame-Options": "DENY",
    });
    expect(matchHeaders(config, "/app/main.css")).toEqual({
      "X-Frame-Options": "DENY",
    });
  });

  test("resolves file candidates", () => {
    expect(fileCandidates("/")).toEqual(["/index.html"]);
    expect(fileCandidates("/docs/")).toEqual(["/docs", "/docs/index.html"]);
  });

  test("blocks traversal and malformed paths", () => {
    expect(safeRequestPath("/a/%2e%2e/b")).toBeNull();
    expect(safeRequestPath("/a/../b")).toBeNull();
    expect(safeRequestPath("/a%5cb")).toBeNull();
    expect(safeRequestPath("/%E0%A4%A")).toBeNull();
    expect(safeRequestPath("/a/%20b")).toBe("/a/ b");
  });

  test("rejects invalid config", () => {
    expect(() => parseRoutingConfig([])).toThrow();
    expect(() => parseRoutingConfig({ redirects: [{ source: "", destination: "/y" }] })).toThrow();
    expect(() =>
      parseRoutingConfig({ rewrites: [{ source: "/x", destination: "https://x" }] }),
    ).toThrow();
  });
});
