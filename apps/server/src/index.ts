import { isValidProjectName } from "@shost/shared";
import { config } from "./config.ts";
import { api } from "./control.ts";
import { handleEdge } from "./edge.ts";
import { ensureLocalBucket } from "./gcs.ts";

function hostnameOf(request: Request): string {
  const raw = request.headers.get("host") ?? new URL(request.url).host;
  const host = raw.trim().toLowerCase();
  return host.replace(/:\d+$/, "");
}

function projectFromHost(host: string): string | null {
  const root = config.rootDomain;
  if (!root || host === root) return null;
  const suffix = `.${root}`;
  if (!host.endsWith(suffix)) return null;
  const name = host.slice(0, -suffix.length);
  if (name.includes(".")) return null;
  return isValidProjectName(name) ? name : null;
}

await ensureLocalBucket();

const server = Bun.serve({
  hostname: "0.0.0.0",
  port: config.port,
  idleTimeout: 60,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return new Response("ok");

    const host = hostnameOf(request);

    const project = projectFromHost(host);
    if (project) return handleEdge(request, project);

    if (!config.controlHosts.has(host)) {
      return new Response("Not Found", { status: 404 });
    }

    return api.fetch(request);
  },
});

console.log(
  `shost server on :${server.port} (root=${config.rootDomain}, bucket=${config.bucketName}, db=${config.dbPath})`,
);
