# shost Architecture

## Overview

`shost` is a minimal static hosting system. It has one Cloud Run service and one GCS bucket.

```
Client / Browser
      |
      | HTTPS  Host: <project>.<root-domain>
      v
+---------------------------------------------+
|  Cloud Run service: shost                   |
|                                             |
|  Host router (apps/server/src/index.ts)     |
|    +-- project subdomain --> Edge           |
|    +-- control host ------> Control API     |
|                                             |
|  Edge (edge.ts)        Control API (control.ts)
|    |                     |                  |
|    | read project        | create/delete/   |
|    | config              | deploy           |
|    v                     v                  |
|  DB CAS helper (db.ts) <-------------------+
|    |                     |                  |
+----|---------------------|------------------+
     |                     |
     v                     v
+----------------+   +-------------------------+
| /tmp/shost.db  |   | GCS bucket              |
| (short TTL     |   |  _meta/shost.db         |
|  cache)        |   |  <project>/<version>/...|
+----------------+   +-------------------------+
```

## Packages

| Path | Role |
| --- | --- |
| `packages/shared` | Shared types, name validation, routing matcher, MIME map |
| `apps/server` | Bun HTTP server: control plane + edge + storage sync |
| `apps/cli` | `shost list`, `create`, `delete`, `deploy` |

Both apps use `@shost/shared` through `workspace:*`.

## Request routing

The server reads the `Host` header for each request.

1. `/healthz` returns `ok`.
2. If `Host` is `<label>.<ROOT_DOMAIN>` and `<label>` matches `^[a-z0-9-]+$`, send the request to the edge with `<label>` as the project name.
3. Otherwise, if `Host` is in `CONTROL_HOSTS` (root domain, `localhost`, `127.0.0.1`, or explicit extra hosts), send the request to the control API.
4. Otherwise, return `404`.

Consequences:

- Project subdomains never serve `/api/*`.
- Control routes are not authenticated. Restrict them by network, IAP, or a private service.

## Control plane

Routes:

| Method | Path | Action |
| --- | --- | --- |
| `GET` | `/api/projects` | List projects with active version and creation time |
| `POST` | `/api/projects` | Validate name, insert project row |
| `DELETE` | `/api/projects/:name` | Delete deployments and project rows, then delete `<name>/` assets |
| `POST` | `/api/projects/:name/deploy` | Extract archive, upload files, activate version |

### Deploy flow

1. Validate project name.
2. Decode `x-shost-config` (base64 JSON) and validate the routing config.
3. Read the request body as a gzip tar archive. Enforce `MAX_DEPLOY_BYTES`.
4. Check that the project exists.
5. Extract the archive to a temp directory. Skip entries that are:
   - not `File` or `Directory` (symlinks, links, devices),
   - absolute paths,
   - paths containing `..`.
6. Reject an archive with zero files.
7. Generate a new version tag (`v<base36 time>-<random>`).
8. Upload each file to `gs://<bucket>/<project>/<version>/<relative path>` with content type and cache control from the file extension.
9. Start a DB write:
   - Insert a `deployments` row.
   - Set `projects.active_version` and `projects.routing_config`.
10. On DB failure, delete the uploaded version prefix and return the error.

Uploads happen before activation. A deploy is visible only after the DB update commits.

## Edge

Input: project name and request URL.

1. Load `active_version` and `routing_config` from the DB. Return `404` when the project has no active version.
2. Decode the path. Return `400` for bad encoding, `..`, `\`, NUL, or paths over 2048 chars.
3. Apply the first matching redirect. Keep the query string when the destination has none.
4. Allow only `GET` and `HEAD`. Return `405` for other methods.
5. Try file candidates in order:
   - exact path,
   - `<path>/index.html`,
   - `/index.html` for `/`.
6. If no file exists, apply the first matching rewrite, then try the same candidates for the target path.
7. If still missing, serve `/404.html` with status `404`, or a plain `404`.
8. Apply all matching header rules. Rules override built-in `Content-Type` and `Cache-Control`.
9. Set `Content-Length`. Omit the body for `HEAD`.

Rule syntax:

- `*` matches one path segment.
- `**` matches many segments.
- `:splat` in a destination is replaced by the first wildcard capture.
- `source` values may omit the leading `/`.

## Storage layout

### GCS bucket

```
gs://<bucket>/
  _meta/shost.db
  <project>/
    <version_tag>/
      index.html
      assets/app.js
      ...
```

- `_meta/shost.db` is the only metadata store.
- Project names cannot contain `_`, so no project can collide with `_meta`.
- Old versions stay in place after a new deploy. `deployments` keeps their audit rows.

### Local file

```
/tmp/shost.db
```

Each instance keeps a local copy for reads. Temp work files use unique names.

## Metadata database

Schema:

```sql
CREATE TABLE projects (
  name TEXT PRIMARY KEY,
  active_version TEXT,
  routing_config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE deployments (
  id TEXT PRIMARY KEY,
  project_name TEXT NOT NULL,
  version_tag TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

### Read path

1. If `/tmp/shost.db` exists and is younger than `DB_TTL_MS`, use it.
2. Else read the remote object generation.
3. If the local file matches that generation, refresh its timestamp.
4. Else download the object to a temp file and rename it to `/tmp/shost.db`.
5. Open a read-only SQLite connection, run the query, close it.

### Write path (optimistic concurrency)

Writes in one process are serialized by an in-process promise lock. Each write then:

1. Read the remote object generation (`null` if the object is missing).
2. Download the object to a unique temp file, or create an empty DB.
3. Open SQLite with WAL mode and run the mutation.
4. Run `PRAGMA wal_checkpoint(TRUNCATE)`.
5. Switch journal mode to `DELETE`, then close. This removes WAL side files before upload.
6. Read the file bytes.
7. Upload with `ifGenerationMatch` set to the observed generation, or `0` for a new object.
8. If upload fails with `412`/`409` precondition, wait with exponential backoff and retry from step 1. Maximum 8 attempts.
9. On success, rename the work file to `/tmp/shost.db` and refresh the cache state.

Multiple Cloud Run instances can write safely because GCS accepts only one upload for a given generation. A failed upload leaves the DB unchanged. The mutator may run more than once on conflict, so it must not have external side effects. Asset uploads happen outside the DB mutator.

## Concurrency and consistency

- Reads can be stale for up to `DB_TTL_MS` on other instances.
- Writes serialize through CAS retries. Throughput is limited by full-file download and upload.
- Cloud Run `/tmp` is per instance and not shared.
- Deploy files are immutable per version. Activation is one DB write.

## Local development

- `docker-compose.yml` runs `fake-gcs-server` on port `4443` with a host volume.
- `gcs-init` calls the fake GCS API to create the bucket.
- The server also creates the bucket at startup when an emulator endpoint is configured.
- `STORAGE_EMULATOR_HOST` switches the Storage client to the local endpoint.
- The CLI sends requests to `SHOST_URL` (default `http://localhost:8080`).
- Edge requests use `Host: <project>.localhost`.

## Deployment

- `Dockerfile` builds a Bun image with only server and shared code.
- Cloud Run serves the control plane on the root domain and the edge on wildcard subdomains.
- A Global External Application Load Balancer with a serverless NEG and a wildcard certificate terminates TLS for `*.<root-domain>`.
- The runtime service account needs `roles/storage.objectAdmin` on the bucket.
