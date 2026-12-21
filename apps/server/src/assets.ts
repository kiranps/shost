import { join } from "node:path";
import { cacheControlFor, contentTypeFor } from "@shost/shared";
import { bucket } from "./gcs.ts";

export async function uploadVersion(
  project: string,
  version: string,
  root: string,
  files: string[],
): Promise<void> {
  let index = 0;
  const workerCount = Math.min(8, files.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (index < files.length) {
      const rel = files[index++];
      const data = Buffer.from(await Bun.file(join(root, rel)).arrayBuffer());
      await bucket.file(`${project}/${version}/${rel}`).save(data, {
        resumable: false,
        contentType: contentTypeFor(rel),
        metadata: { cacheControl: cacheControlFor(rel) },
      });
    }
  });

  await Promise.all(workers);
}

async function deletePrefix(prefix: string): Promise<void> {
  try {
    await bucket.deleteFiles({ prefix, force: true });
  } catch (err) {
    if ((err as { code?: number }).code === 404) return;
    throw err;
  }
}

export async function deleteVersion(project: string, version: string): Promise<void> {
  await deletePrefix(`${project}/${version}/`);
}

export async function deleteProjectAssets(project: string): Promise<void> {
  await deletePrefix(`${project}/`);
}
