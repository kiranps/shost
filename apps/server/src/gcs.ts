import { Storage } from "@google-cloud/storage";
import { config } from "./config.ts";

export const DB_OBJECT = "_meta/shost.db";

const options: ConstructorParameters<typeof Storage>[0] = {
  projectId: config.projectId,
};

if (config.gcsEndpoint) {
  options.apiEndpoint = /^https?:\/\//.test(config.gcsEndpoint)
    ? config.gcsEndpoint
    : `http://${config.gcsEndpoint}`;
  delete process.env.STORAGE_EMULATOR_HOST;
}

export const storage = new Storage(options);
export const bucket = storage.bucket(config.bucketName);

export async function ensureLocalBucket(): Promise<void> {
  if (!config.gcsEndpoint) return;
  const [exists] = await bucket.exists();
  if (exists) return;
  try {
    await bucket.create();
  } catch (err) {
    if ((err as { code?: number }).code !== 409) throw err;
  }
}
