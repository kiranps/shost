export type RedirectStatus = 301 | 302 | 303 | 307 | 308;

export interface RedirectRule {
  source: string;
  destination: string;
  type?: RedirectStatus;
}

export interface RewriteRule {
  source: string;
  destination: string;
}

export interface HeaderValue {
  key: string;
  value: string;
}

export interface HeaderRule {
  source: string;
  headers: HeaderValue[];
}

export interface RoutingConfig {
  redirects?: RedirectRule[];
  rewrites?: RewriteRule[];
  headers?: HeaderRule[];
}

export interface Project {
  name: string;
  active_version: string | null;
  routing_config: string;
  created_at: string;
}

export interface Deployment {
  id: string;
  project_name: string;
  version_tag: string;
  created_at: string;
}

export interface ProjectInfo {
  name: string;
  activeVersion: string | null;
  createdAt: string;
}

export interface DeploymentInfo {
  id: string;
  project: string;
  version: string;
  createdAt: string;
}

export interface DeployResult extends DeploymentInfo {
  files: number;
}
