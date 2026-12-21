export const PROJECT_NAME_RE = /^[a-z0-9-]+$/;

export function isValidProjectName(name: string): boolean {
  return name.length > 0 && name.length <= 63 && PROJECT_NAME_RE.test(name);
}

export function assertProjectName(name: string): string {
  if (!isValidProjectName(name)) {
    throw new Error(`invalid project name "${name}": must match ${PROJECT_NAME_RE}`);
  }
  return name;
}

export function newVersionTag(now = Date.now()): string {
  return `v${now.toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}
