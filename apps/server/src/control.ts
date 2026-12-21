import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isValidProjectName,
  newVersionTag,
  parseRoutingConfig,
  type DeployResult,
  type ProjectInfo,
  type RoutingConfig,
} from "@shost/shared";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { extractSite } from "./archive.ts";
import { deleteProjectAssets, deleteVersion, uploadVersion } from "./assets.ts";
import { config } from "./config.ts";
import { readDb, writeDb } from "./db.ts";
import { BadRequestError, ConflictError, HttpError, NotFoundError } from "./errors.ts";

interface ProjectRow {
  name: string;
  active_version: string | null;
  routing_config: string;
  created_at: string;
}

export const api = new Hono();

api.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: err.message }, err.status as ContentfulStatusCode);
  }
  console.error("unhandled control plane error", err);
  return c.json({ error: "internal error" }, 500);
});

api.notFound((c) => c.json({ error: "not found" }, 404));

api.get("/api/projects", async (c) => {
  const rows = await readDb(
    (db) =>
      db
        .query(
          "SELECT name, active_version, routing_config, created_at FROM projects ORDER BY name",
        )
        .all() as ProjectRow[],
  );
  const projects: ProjectInfo[] = rows.map((row) => ({
    name: row.name,
    activeVersion: row.active_version,
    createdAt: row.created_at,
  }));
  return c.json(projects);
});

api.post("/api/projects", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
  const name = body?.name;
  if (typeof name !== "string" || !isValidProjectName(name)) {
    throw new BadRequestError("invalid project name: must match ^[a-z0-9-]+$ (max 63 chars)");
  }

  const project = await writeDb<ProjectInfo>((db) => {
    const existing = db.query("SELECT 1 FROM projects WHERE name = ?").get(name);
    if (existing) throw new ConflictError(`project ${name} already exists`);

    const createdAt = new Date().toISOString();
    db.query(
      "INSERT INTO projects (name, active_version, routing_config, created_at) VALUES (?, NULL, '{}', ?)",
    ).run(name, createdAt);
    return { name, activeVersion: null, createdAt };
  });

  return c.json(project, 201);
});

api.delete("/api/projects/:name", async (c) => {
  const name = c.req.param("name");
  if (!isValidProjectName(name)) throw new BadRequestError("invalid project name");

  await writeDb((db) => {
    const existing = db.query("SELECT 1 FROM projects WHERE name = ?").get(name);
    if (!existing) throw new NotFoundError(`project ${name} not found`);
    db.query("DELETE FROM deployments WHERE project_name = ?").run(name);
    db.query("DELETE FROM projects WHERE name = ?").run(name);
  });

  try {
    await deleteProjectAssets(name);
  } catch (err) {
    console.error(`asset cleanup failed for ${name}`, err);
  }

  return c.json({ name, deleted: true });
});

api.post("/api/projects/:name/deploy", async (c) => {
  const name = c.req.param("name");
  if (!isValidProjectName(name)) throw new BadRequestError("invalid project name");

  const configHeader = c.req.header("x-shost-config") ?? "";
  if (configHeader.length > Math.ceil((config.maxConfigBytes * 4) / 3) + 4) {
    return c.json({ error: "hosting config too large" }, 413);
  }

  let routing: RoutingConfig;
  try {
    const raw = configHeader ? Buffer.from(configHeader, "base64").toString("utf8") : "{}";
    routing = parseRoutingConfig(JSON.parse(raw));
  } catch (err) {
    throw new BadRequestError(`invalid hosting config: ${(err as Error).message}`);
  }

  const declaredLength = Number(c.req.header("content-length") ?? "0");
  if (declaredLength > config.maxDeployBytes) {
    return c.json({ error: "archive too large" }, 413);
  }

  const archive = Buffer.from(await c.req.arrayBuffer());
  if (archive.length === 0) throw new BadRequestError("empty archive");
  if (archive.length > config.maxDeployBytes) {
    return c.json({ error: "archive too large" }, 413);
  }

  const exists = await readDb((db) =>
    Boolean(db.query("SELECT 1 FROM projects WHERE name = ?").get(name)),
  );
  if (!exists) throw new NotFoundError(`project ${name} not found`);

  const version = newVersionTag();
  const workDir = await mkdtemp(join(tmpdir(), "shost-deploy-"));
  const archivePath = join(workDir, "site.tar.gz");
  const siteDir = join(workDir, "site");

  try {
    await Bun.write(archivePath, archive);
    await mkdir(siteDir, { recursive: true });
    const files = await extractSite(archivePath, siteDir);
    if (files.length === 0) throw new BadRequestError("archive contains no files");
    await uploadVersion(name, version, siteDir, files);

    const result = await writeDb<DeployResult>((db) => {
      const project = db
        .query("SELECT name FROM projects WHERE name = ?")
        .get(name) as { name: string } | null;
      if (!project) throw new NotFoundError(`project ${name} not found`);

      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      db.query(
        "INSERT INTO deployments (id, project_name, version_tag, created_at) VALUES (?, ?, ?, ?)",
      ).run(id, name, version, createdAt);
      db.query("UPDATE projects SET active_version = ?, routing_config = ? WHERE name = ?").run(
        version,
        JSON.stringify(routing),
        name,
      );
      return { id, project: name, version, createdAt, files: files.length };
    });

    return c.json(result, 201);
  } catch (err) {
    await deleteVersion(name, version).catch(() => {});
    throw err;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
