import type {
  HeaderRule,
  RedirectRule,
  RedirectStatus,
  RewriteRule,
  RoutingConfig,
} from "./types.ts";

const MAX_RULES = 200;
const MAX_PATTERN_LENGTH = 512;
const REDIRECT_STATUSES: RedirectStatus[] = [301, 302, 303, 307, 308];

const compiled = new Map<string, RegExp>();

function compile(source: string): RegExp {
  const cached = compiled.get(source);
  if (cached) return cached;

  const pattern = source.startsWith("/") ? source : `/${source}`;
  let body = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        body += "(.*)";
        i++;
      } else {
        body += "([^/]*)";
      }
    } else {
      body += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  const regex = new RegExp(`^${body}$`);
  compiled.set(source, regex);
  return regex;
}

export interface PatternMatch {
  splat: string;
}

export function matchPattern(source: string, pathname: string): PatternMatch | null {
  const match = compile(source).exec(pathname);
  if (!match) return null;
  return { splat: match[1] ?? "" };
}

export function substituteSplat(destination: string, splat: string): string {
  return destination.replaceAll(":splat", splat);
}

export interface RedirectResult {
  status: RedirectStatus;
  location: string;
}

export function matchRedirect(
  config: RoutingConfig,
  pathname: string,
  search = "",
): RedirectResult | null {
  for (const rule of config.redirects ?? []) {
    const match = matchPattern(rule.source, pathname);
    if (!match) continue;
    let location = substituteSplat(rule.destination, match.splat);
    if (search && !location.includes("?")) location += search;
    return { status: rule.type ?? 301, location };
  }
  return null;
}

export function matchRewrite(config: RoutingConfig, pathname: string): string | null {
  for (const rule of config.rewrites ?? []) {
    const match = matchPattern(rule.source, pathname);
    if (match) return substituteSplat(rule.destination, match.splat);
  }
  return null;
}

export function matchHeaders(config: RoutingConfig, pathname: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const rule of config.headers ?? []) {
    if (!matchPattern(rule.source, pathname)) continue;
    for (const header of rule.headers) headers[header.key] = header.value;
  }
  return headers;
}

export function fileCandidates(pathname: string): string[] {
  if (pathname === "/") return ["/index.html"];
  const base = pathname.replace(/\/+$/, "");
  if (base === "") return ["/index.html"];
  return [base, `${base}/index.html`];
}

export function safeRequestPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith("/")) decoded = `/${decoded}`;
  if (decoded.length > 2048) return null;
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  for (const segment of decoded.split("/")) {
    if (segment === "..") return null;
  }
  return decoded;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function requireSource(value: unknown, field: string): string {
  const source = requireString(value, field);
  if (source.length > MAX_PATTERN_LENGTH) throw new Error(`${field} is too long`);
  return source;
}

function requireList(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (value.length > MAX_RULES) throw new Error(`${field} has too many rules`);
  return value;
}

function parseRedirect(value: unknown, index: number): RedirectRule {
  if (!isRecord(value)) throw new Error(`redirects[${index}] must be an object`);
  const rule: RedirectRule = {
    source: requireSource(value.source, `redirects[${index}].source`),
    destination: requireString(value.destination, `redirects[${index}].destination`),
  };
  if (value.type !== undefined) {
    const type = Number(value.type);
    if (!REDIRECT_STATUSES.includes(type as RedirectStatus)) {
      throw new Error(`redirects[${index}].type must be one of ${REDIRECT_STATUSES.join(", ")}`);
    }
    rule.type = type as RedirectStatus;
  }
  return rule;
}

function parseRewrite(value: unknown, index: number): RewriteRule {
  if (!isRecord(value)) throw new Error(`rewrites[${index}] must be an object`);
  const destination = requireString(value.destination, `rewrites[${index}].destination`);
  if (!destination.startsWith("/")) {
    throw new Error(`rewrites[${index}].destination must start with "/"`);
  }
  return {
    source: requireSource(value.source, `rewrites[${index}].source`),
    destination,
  };
}

function parseHeader(value: unknown, index: number): HeaderRule {
  if (!isRecord(value)) throw new Error(`headers[${index}] must be an object`);
  const headers = requireList(value.headers, `headers[${index}].headers`).map((entry, i) => {
    if (!isRecord(entry)) throw new Error(`headers[${index}].headers[${i}] must be an object`);
    return {
      key: requireString(entry.key, `headers[${index}].headers[${i}].key`),
      value: requireString(entry.value, `headers[${index}].headers[${i}].value`),
    };
  });
  return {
    source: requireSource(value.source, `headers[${index}].source`),
    headers,
  };
}

export function parseRoutingConfig(value: unknown): RoutingConfig {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error("hosting config must be a JSON object");

  const config: RoutingConfig = {};
  if (value.redirects !== undefined) {
    config.redirects = requireList(value.redirects, "redirects").map(parseRedirect);
  }
  if (value.rewrites !== undefined) {
    config.rewrites = requireList(value.rewrites, "rewrites").map(parseRewrite);
  }
  if (value.headers !== undefined) {
    config.headers = requireList(value.headers, "headers").map(parseHeader);
  }
  return config;
}
