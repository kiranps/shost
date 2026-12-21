#!/usr/bin/env bun
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  assertProjectName,
  parseRoutingConfig,
  type DeployResult,
  type ProjectInfo,
} from "@shost/shared";
import * as tar from "tar";

const HELP = `shost - minimal serverless hosting

Usage:
  shost list
  shost create <project-name>
  shost delete <project-name>
  shost deploy <project-name> --dir ./dist [--config ./hosting.json]

Environment:
  SHOST_URL   Control plane URL (default: http://localhost:8080)
`;

const baseUrl = (process.env.SHOST_URL ?? "http://localhost:8080").replace(/\/+$/, "");

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const message = (data as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    throw new Error(message);
  }
  return data;
}

async function list(): Promise<void> {
  const res = await fetch(`${baseUrl}/api/projects`);
  const projects = (await readJson(res)) as ProjectInfo[];
  if (projects.length === 0) {
    console.log("no projects");
    return;
  }
  console.log("NAME\tACTIVE VERSION\tCREATED AT");
  for (const project of projects) {
    console.log(
      `${project.name}\t${project.activeVersion ?? "-"}\t${project.createdAt}`,
    );
  }
}

async function create(name: string): Promise<void> {
  assertProjectName(name);
  const res = await fetch(`${baseUrl}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  await readJson(res);
  console.log(`created project ${name}`);
}

async function remove(name: string): Promise<void> {
  assertProjectName(name);
  const res = await fetch(`${baseUrl}/api/projects/${name}`, { method: "DELETE" });
  await readJson(res);
  console.log(`deleted project ${name}`);
}

async function deploy(name: string, dirArg: string, configArg?: string): Promise<void> {
  assertProjectName(name);
  const dir = resolve(dirArg);

  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`directory not found: ${dir}`);

  const configPath = configArg ? resolve(configArg) : join(dir, "hosting.json");
  let raw = "{}";
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    if (configArg) throw new Error(`cannot read config: ${configPath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`invalid JSON in ${configPath}`);
  }
  const routing = parseRoutingConfig(parsed);

  const workDir = await mkdtemp(join(tmpdir(), "shost-cli-"));
  const archivePath = join(workDir, "site.tar.gz");

  try {
    await tar.c({ gzip: true, portable: true, cwd: dir, file: archivePath }, ["."]);

    const res = await fetch(`${baseUrl}/api/projects/${name}/deploy`, {
      method: "POST",
      headers: {
        "content-type": "application/gzip",
        "x-shost-config": Buffer.from(JSON.stringify(routing)).toString("base64"),
      },
      body: Bun.file(archivePath),
    });

    const result = (await readJson(res)) as DeployResult;
    console.log(`deployed ${result.project} ${result.version} (${result.files} files)`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "./dist" },
      config: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(HELP);
    return;
  }

  const [command, projectName] = positionals;

  if (command === "list") {
    await list();
    return;
  }

  if (command === "create") {
    if (!projectName) throw new Error("missing project name");
    await create(projectName);
    return;
  }

  if (command === "delete") {
    if (!projectName) throw new Error("missing project name");
    await remove(projectName);
    return;
  }

  if (command === "deploy") {
    if (!projectName) throw new Error("missing project name");
    await deploy(projectName, values.dir ?? "./dist", values.config);
    return;
  }

  console.error(HELP);
  process.exitCode = command ? 1 : 0;
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`error: ${message}`);
  process.exit(1);
});
