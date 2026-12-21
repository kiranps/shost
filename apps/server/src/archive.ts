import { mkdir, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import * as tar from "tar";
import { BadRequestError } from "./errors.ts";

async function walk(root: string): Promise<string[]> {
  const files: string[] = [];

  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) await visit(abs);
      else if (entry.isFile()) files.push(relative(root, abs).split(sep).join("/"));
    }
  }

  await visit(root);
  return files.sort();
}

export async function extractSite(archivePath: string, destDir: string): Promise<string[]> {
  await mkdir(destDir, { recursive: true });

  try {
    await tar.x({
      file: archivePath,
      cwd: destDir,
      strict: true,
      preservePaths: false,
      filter: (path, entry) => {
        const type = (entry as { type?: string }).type;
        if (type !== "File" && type !== "Directory") return false;
        const clean = path.replace(/^\.\//, "");
        if (!clean || clean === ".") return false;
        if (clean.startsWith("/") || clean.split("/").includes("..")) return false;
        return true;
      },
    });
  } catch (err) {
    throw new BadRequestError(`invalid deploy archive: ${(err as Error).message}`);
  }

  return walk(destDir);
}
