# shost

Minimal serverless static hosting. Firebase Hosting style, on Cloud Run and GCS.

- One Cloud Run service serves the edge and the control plane.
- Metadata is one SQLite file in GCS: `gs://<bucket>/_meta/shost.db`.
- Site files live in GCS: `gs://<bucket>/<project>/<version>/...`.
- Subdomain format: `<project>.<root-domain>`.

## Layout

```
apps/server        Bun HTTP server: control plane API + edge router
apps/cli           shost create | delete | deploy
packages/shared    types, name check, routing matcher, MIME map
```

## Local development

1. Start fake GCS and create the bucket:

   ```sh
   docker compose up -d
   ```

2. Copy env and start the server:

   ```sh
   cp .env.example .env
   bun install
   bun run start
   ```

3. Use the CLI:

   ```sh
   bun run cli -- list
   bun run cli -- create demo
   bun run cli -- deploy demo --dir ./dist --config ./hosting.json
   bun run cli -- delete demo
   ```

4. Call the edge with a Host header:

   ```sh
   curl -H 'Host: demo.localhost' http://localhost:8080/
   ```

`*.localhost` resolves to `127.0.0.1` in most browsers.

### hosting.json

```json
{
  "redirects": [
    { "source": "/old/**", "destination": "/new/:splat", "type": 302 }
  ],
  "rewrites": [
    { "source": "/app/**", "destination": "/index.html" }
  ],
  "headers": [
    {
      "source": "/assets/**",
      "headers": [{ "key": "Cache-Control", "value": "public, max-age=31536000" }]
    }
  ]
}
```

Rules use Firebase glob syntax: `*` matches one path segment, `**` matches many. `:splat` takes the `**` capture. `headers` is optional per source. `public`, `cleanUrls`, and `trailingSlash` are ignored. `--dir` is the site root. If `--config` is omitted, the CLI reads `hosting.json` in that directory when the file exists.

The CLI sends the site as a gzipped tar archive in the request body. The config travels in the `x-shost-config` header as base64 JSON.

## Server behaviour

### Control plane

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/projects` | List projects |
| POST | `/api/projects` | Create project. Body: `{"name":"demo"}` |
| DELETE | `/api/projects/:name` | Delete project, deployments, and GCS assets |
| POST | `/api/projects/:name/deploy` | Upload archive and activate a new version |

Control routes are served only when the request host is the root domain or in `CONTROL_HOSTS`. Subdomain hosts go to the edge only. There is no authentication. Use a private Cloud Run service, internal load balancer, or IAP for the control host.

### Edge

Host format: `<project_name>.<ROOT_DOMAIN>`. Name must match `^[a-z0-9-]+$` (max 63 chars).

Request order:

1. Parse and validate the path. Reject traversal (`..`, `\`, NUL) with 400.
2. Match `redirects`. First match wins. Query string is kept when the destination has none.
3. Serve the exact file, then `<path>/index.html` (or `/index.html` for `/`).
4. Match `rewrites`. First match wins. Serve the target file.
5. Fall back to `/404.html` with status 404, else plain `404`.
6. Apply all matching `headers` rules. They override built-in headers.

Only `GET` and `HEAD` are served. Other methods get `405`.

### SQLite in GCS with CAS

`_meta/shost.db` is the single source of truth.

Reads:

- Use the local file in `/tmp` for `DB_TTL_MS`.
- After TTL, check the GCS object generation. Download only when it changed.

Writes:

1. Read the remote object generation.
2. Download the DB to a temp file (or start empty when generation is null).
3. Run the mutation in SQLite with WAL, then `wal_checkpoint(TRUNCATE)`, then close.
4. Upload with `ifGenerationMatch` set to the observed generation (`0` for create).
5. On precondition failure, retry from step 1 with backoff.
6. Writes in one process are serialized by an in-process lock.

Tables:

```sql
projects(name TEXT PRIMARY KEY, active_version TEXT, routing_config TEXT, created_at TEXT)
deployments(id TEXT PRIMARY KEY, project_name TEXT, version_tag TEXT, created_at TEXT)
```

`deployments` is an audit log. Old versions are not removed automatically.

### Local GCS switch

`STORAGE_EMULATOR_HOST` (or `GCS_ENDPOINT`) points the Storage client at fake GCS. Example: `http://localhost:4443`. Without it, the client uses normal Google Cloud credentials and endpoints.

## Deploy to Cloud Run

Set variables:

```sh
export PROJECT_ID=my-project
export REGION=us-central1
export BUCKET=my-shost-bucket
export ROOT_DOMAIN=example.com
```

Create the bucket and grant the Cloud Run runtime service account access:

```sh
gcloud storage buckets create "gs://$BUCKET" --location="$REGION"
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" \
  --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --role="roles/storage.objectAdmin"
```

Deploy from source:

```sh
gcloud run deploy shost \
  --source . \
  --region "$REGION" \
  --allow-unauthenticated \
  --min-instances 1 \
  --max-instances 10 \
  --set-env-vars "GCS_BUCKET=$BUCKET,ROOT_DOMAIN=$ROOT_DOMAIN,GOOGLE_CLOUD_PROJECT=$PROJECT_ID"
```

Control routes answer on the root domain (`https://example.com`). Project subdomains go only to the edge, so they never expose `/api/*`. To call the API through the Cloud Run URL instead, add that host to `CONTROL_HOSTS`.

Point the CLI at the control host:

```sh
SHOST_URL=https://example.com bun run cli -- deploy demo --dir ./dist
```

Build and push the image manually if needed:

```sh
gcloud builds submit --tag "gcr.io/$PROJECT_ID/shost"
gcloud run deploy shost --image "gcr.io/$PROJECT_ID/shost" --region "$REGION" --allow-unauthenticated
```

Keep `min-instances=1` to reduce cold starts. Set `--max-instances` low if the SQLite write rate is high. Every write uploads the full DB.

## Wildcard DNS and TLS

Cloud Run domain mappings do not support wildcard hosts. Use a Global External Application Load Balancer with a serverless NEG:

1. Create a serverless NEG for the `shost` Cloud Run service in `$REGION`.
2. Create a backend service with that NEG.
3. Create a URL map with a default backend for `example.com` and `*.example.com`.
4. Reserve a global static IP and attach it to the HTTPS proxy.
5. Create a Google-managed certificate that covers `example.com` and `*.example.com`.
   - With Certificate Manager, create a DNS authorization and add the CNAME record it gives you.
   - Then reference the certificate in the target HTTPS proxy.
6. In Cloud DNS, add:
   - `example.com. A <LB_IP>` and `AAAA <LB_IP>` (as needed).
   - `*.example.com. A <LB_IP>` and `AAAA <LB_IP>` (as needed).

The wildcard record sends every `<project>.example.com` to the same Cloud Run service. The edge reads `Host` and picks the project.

For a quick test before DNS is ready:

```sh
curl -H 'Host: demo.example.com' "https://shost-<hash>-<region>.a.run.app/"
```

## Limits

- No authentication. Protect `/api/*` via network controls or IAP.
- SQLite CAS limits write throughput. Reads scale with Cloud Run instances.
- Each instance caches the DB for `DB_TTL_MS`, so deploys and deletes are visible after at most that delay on other instances.
- Deploy archive limit: `MAX_DEPLOY_BYTES` (default 100 MiB). Config limit: `MAX_CONFIG_BYTES` (default 64 KiB).
