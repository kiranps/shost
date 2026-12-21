function env(name: string, fallback = ""): string {
  return Bun.env[name] ?? fallback;
}

function numberEnv(name: string, fallback: number): number {
  const value = Number(env(name, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
}

const rootDomain = env("ROOT_DOMAIN", "localhost").toLowerCase().replace(/^\./, "");

const controlHosts = new Set(
  [rootDomain, "localhost", "127.0.0.1", ...env("CONTROL_HOSTS").split(",")]
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);

export const config = {
  port: numberEnv("PORT", 8080),
  bucketName: env("GCS_BUCKET", "shost"),
  rootDomain,
  controlHosts,
  dbPath: env("DB_PATH", "/tmp/shost.db"),
  dbTtlMs: numberEnv("DB_TTL_MS", 1500),
  gcsEndpoint: env("STORAGE_EMULATOR_HOST") || env("GCS_ENDPOINT"),
  projectId: env("GOOGLE_CLOUD_PROJECT", "shost-local"),
  maxDeployBytes: numberEnv("MAX_DEPLOY_BYTES", 100 * 1024 * 1024),
  maxConfigBytes: numberEnv("MAX_CONFIG_BYTES", 64 * 1024),
};
