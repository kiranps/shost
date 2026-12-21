import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";
import { bucket, DB_OBJECT } from "./gcs.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  name TEXT PRIMARY KEY,
  active_version TEXT,
  routing_config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  project_name TEXT NOT NULL,
  version_tag TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deployments_project
  ON deployments (project_name, created_at DESC);
`;

type Mutator<T> = (db: Database) => T;

interface CacheState {
  generation: string | null;
  loadedAt: number;
}

let cache: CacheState = { generation: null, loadedAt: 0 };

function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function remoteGeneration(): Promise<string | null> {
  try {
    const [meta] = await bucket.file(DB_OBJECT).getMetadata();
    return meta.generation ? String(meta.generation) : null;
  } catch (err) {
    if ((err as { code?: number }).code === 404) return null;
    throw err;
  }
}

function isPreconditionFailure(err: unknown): boolean {
  const e = err as { code?: number | string; message?: string };
  const code = Number(e.code);
  if (code === 412 || code === 409) return true;
  return /precondition|ifGenerationMatch/i.test(e.message ?? "");
}

function createEmptyDb(path: string): void {
  const db = new Database(path, { create: true, readwrite: true });
  try {
    db.exec("PRAGMA journal_mode=DELETE;");
    db.exec(SCHEMA);
  } finally {
    db.close();
  }
}

function prepareWorkDb(path: string): Database {
  const db = new Database(path, { create: true, readwrite: true });
  try {
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec("PRAGMA busy_timeout=5000;");
    db.exec(SCHEMA);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

async function ensureLocalDb(): Promise<void> {
  const now = Date.now();
  if (existsSync(config.dbPath) && now - cache.loadedAt < config.dbTtlMs) return;

  const generation = await remoteGeneration();
  if (generation !== null && generation === cache.generation && existsSync(config.dbPath)) {
    cache.loadedAt = now;
    return;
  }

  ensureParent(config.dbPath);
  if (generation === null) {
    rmSync(config.dbPath, { force: true });
    createEmptyDb(config.dbPath);
    cache = { generation: null, loadedAt: Date.now() };
    return;
  }

  const tmp = `${config.dbPath}.${crypto.randomUUID()}.download`;
  try {
    await bucket.file(DB_OBJECT).download({ destination: tmp });
    renameSync(tmp, config.dbPath);
  } finally {
    rmSync(tmp, { force: true });
  }
  cache = { generation, loadedAt: Date.now() };
}

export async function readDb<T>(fn: Mutator<T>): Promise<T> {
  await ensureLocalDb();
  const db = new Database(config.dbPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

let writeLock: Promise<void> = Promise.resolve();

export function writeDb<T>(fn: Mutator<T>): Promise<T> {
  const previous = writeLock;
  let release!: () => void;
  writeLock = new Promise<void>((resolve) => {
    release = resolve;
  });

  return previous.then(async () => {
    try {
      return await writeDbUnlocked(fn);
    } finally {
      release();
    }
  });
}

async function writeDbUnlocked<T>(fn: Mutator<T>): Promise<T> {
  const maxAttempts = 8;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const generation = await remoteGeneration();
    const work = `${config.dbPath}.${crypto.randomUUID()}.work`;
    ensureParent(work);

    try {
      if (generation !== null) {
        await bucket.file(DB_OBJECT).download({ destination: work });
      }

      const db = prepareWorkDb(work);
      let result: T;
      try {
        result = fn(db);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        db.exec("PRAGMA journal_mode=DELETE;");
      } finally {
        db.close();
      }

      rmSync(`${work}-wal`, { force: true });
      rmSync(`${work}-shm`, { force: true });

      const data = Buffer.from(await Bun.file(work).arrayBuffer());
      try {
        await bucket.file(DB_OBJECT).save(data, {
          resumable: false,
          contentType: "application/vnd.sqlite3",
          preconditionOpts: { ifGenerationMatch: generation ?? "0" },
        });
      } catch (err) {
        if (isPreconditionFailure(err)) {
          const backoff = Math.min(50 * 2 ** attempt, 1000);
          await sleep(backoff + Math.floor(Math.random() * 50));
          continue;
        }
        throw err;
      }

      renameSync(work, config.dbPath);
      const newGeneration = await remoteGeneration().catch(() => null);
      cache = { generation: newGeneration, loadedAt: Date.now() };
      return result;
    } finally {
      rmSync(work, { force: true });
      rmSync(`${work}-wal`, { force: true });
      rmSync(`${work}-shm`, { force: true });
    }
  }

  throw new Error("database write conflict: too many retries");
}
