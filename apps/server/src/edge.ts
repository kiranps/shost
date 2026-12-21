import {
  cacheControlFor,
  contentTypeFor,
  fileCandidates,
  matchHeaders,
  matchRedirect,
  matchRewrite,
  parseRoutingConfig,
  safeRequestPath,
  type RoutingConfig,
} from "@shost/shared";
import { readDb } from "./db.ts";
import { bucket } from "./gcs.ts";

interface Site {
  version: string;
  routing: RoutingConfig;
}

interface ProjectRow {
  active_version: string | null;
  routing_config: string | null;
}

interface FetchedFile {
  data: Buffer;
  path: string;
}

async function loadSite(name: string): Promise<Site | null> {
  const row = await readDb(
    (db) =>
      db
        .query("SELECT active_version, routing_config FROM projects WHERE name = ?")
        .get(name) as ProjectRow | null,
  );
  if (!row?.active_version) return null;

  let routing: RoutingConfig = {};
  try {
    routing = parseRoutingConfig(JSON.parse(row.routing_config || "{}"));
  } catch {
    routing = {};
  }
  return { version: row.active_version, routing };
}

async function fetchFile(prefix: string, path: string): Promise<FetchedFile | null> {
  try {
    const [data] = await bucket.file(`${prefix}${path}`).download();
    return { data, path };
  } catch (err) {
    const code = Number((err as { code?: number | string }).code);
    if (code === 404) return null;
    throw err;
  }
}

async function firstFile(prefix: string, paths: string[]): Promise<FetchedFile | null> {
  for (const path of paths) {
    const file = await fetchFile(prefix, path);
    if (file) return file;
  }
  return null;
}

function buildHeaders(defaults: Record<string, string>, extra: Record<string, string>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(defaults)) headers.set(key, value);
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return headers;
}

export async function handleEdge(request: Request, projectName: string): Promise<Response> {
  const url = new URL(request.url);
  const site = await loadSite(projectName);
  if (!site) return new Response("Not Found", { status: 404 });

  const path = safeRequestPath(url.pathname);
  if (path === null) return new Response("Bad Request", { status: 400 });

  const extraHeaders = matchHeaders(site.routing, path);

  const redirect = matchRedirect(site.routing, path, url.search);
  if (redirect) {
    const headers = buildHeaders({}, extraHeaders);
    headers.set("location", redirect.location);
    return new Response(null, { status: redirect.status, headers });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    const headers = buildHeaders({ allow: "GET, HEAD" }, extraHeaders);
    return new Response("Method Not Allowed", { status: 405, headers });
  }

  const prefix = `${projectName}/${site.version}`;
  let file = await firstFile(prefix, fileCandidates(path));
  let status = 200;

  if (!file) {
    const rewritten = matchRewrite(site.routing, path);
    if (rewritten !== null) {
      const target = safeRequestPath(rewritten);
      if (target !== null) file = await firstFile(prefix, fileCandidates(target));
    }
  }

  if (!file) {
    file = await fetchFile(prefix, "/404.html");
    status = 404;
  }

  if (!file) {
    const headers = buildHeaders(
      { "content-type": "text/plain; charset=utf-8" },
      extraHeaders,
    );
    return new Response("Not Found", { status: 404, headers });
  }

  const headers = buildHeaders(
    {
      "content-type": contentTypeFor(file.path),
      "cache-control": cacheControlFor(file.path),
    },
    extraHeaders,
  );
  headers.set("content-length", String(file.data.length));

  return new Response(request.method === "HEAD" ? null : file.data, { status, headers });
}
