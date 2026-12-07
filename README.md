# docker-status-api
A Vibe-code driven Dashy widget for showing docker containers with their status and update functionality.

## Environment Variables

The API reads the following environment variables from app/server.js.

| Variable | Required | Default | Example | Description |
| --- | --- | --- | --- | --- |
| LOCAL_LABEL | No | nas | nas | Label used for this local server in combined responses and the dashboard widget. |
| REMOTE_SERVERS | No | empty | windows=http://192.168.1.100:3000,<br>pi=http://192.168.1.50:3000 | Comma-separated list of remote servers in label=url format. Used by /all-containers and remote /update proxying. |
| EXCLUDE_IMAGES | No | empty | ghcr.io/immich-app/postgres,redis | Comma-separated image match patterns. If a container image contains one of these values, it is excluded from results. |
| EXCLUDE_NAMES | No | empty | immich_postgres,some_other | Comma-separated exact container names to exclude from results. |
| GHCR_TOKENS | No | empty | ghcr.io/hwndmaster=<br>ghp_xxx,ghcr.io/acme=ghp_yyy | Comma-separated prefix=token pairs used for authenticated GHCR requests and private-image pulls. Longest matching image prefix wins. |
| ENABLE_TIMING_LOGS | No | true (anything except 0) | 1 | Enables timing logs for /containers and per-container resolution. Set to 0 to disable timing logs. |
| INCLUDE_PRERELEASES | No | false | 1 | Include pre-release versions (beta, rc, alpha, preview, canary, nightly, snapshot, dev, ...) when resolving the latest version. Off by default, so the Latest column and the Update button track stable releases only. A container already running a pre-release keeps seeing pre-releases regardless of this setting, so it is never offered a downgrade. |
| REGISTRY_HTTP_TIMEOUT_MS | No | 4000 | 3000 | Per HTTPS request timeout (ms) for registry calls such as GHCR token and tags endpoints. |
| GHCR_LATEST_CHAIN_TIMEOUT_MS | No | 6000 | 5000 | Total timeout (ms) for the full GHCR latest-created lookup chain (token + manifest + optional config blob). |
| GHCR_LATEST_CREATED_TTL_MS | No | 300000 (5 minutes) | 120000 | Cache TTL (ms) for GHCR latest-created timestamps. Set to 0 to disable this cache. |

## Updates

The Update button (`POST /update/:name`) takes one of two paths:

- **docker compose**: for a container created by compose whose compose files are readable inside docker-status-api. The images of the project's running services are pulled (with `GHCR_TOKENS` auth), then `docker compose up -d <running services>` recreates whatever differs from the compose file, so edits to env, ports, volumes or image tags are applied. Stopped services stay stopped.
- **container copy**: for everything else. The image is pulled and the container is recreated from its current settings, minus the defaults it inherited from the old image. Compose-file edits are not applied; the dashboard says why compose was skipped.

For the compose path, mount the directory holding the compose projects at the **same path** as on the host, so relative paths in the compose files resolve to the right host paths:

```yaml
volumes:
  - /volume2/docker:/volume2/docker:ro
```

`/debug/<container>` shows under `composeUpdate` which path an update would take. Docker Desktop for Windows records `C:\...` paths, which aren't readable here, so those containers use the container copy. docker-status-api never updates its own container or project; run `docker compose up -d --build` for it on the host.

## Resource usage

Expanding a row shows, for each running container, what it has used since it last started:

- **Disk**: bytes read from and written to block devices, with the daily average. A container averaging more than 10 GiB of writes a day, once it has run for an hour, gets ⚠ next to its name, so it stands out without expanding the row; hover over it for the figures.
- **Net**: bytes received and sent on all of its interfaces, with the daily average.
- **CPU**: the current usage, as in the CPU column, next to the average since start and the uptime. 100% is one full core.

The figures are Docker's counters, so they restart from zero whenever the container restarts. Some writes are not counted:

- Writes to a bind mount of a Windows path (`C:\...`) on Docker Desktop go through the file share, not a block device. Named volumes and the container's own filesystem live on Docker Desktop's virtual disk and are counted.
- On a cgroup v1 host (`docker info` shows `Cgroup Version: 1`), buffered writes are mostly charged to the host rather than the container, so Disk write reads much lower than the truth. cgroup v2 hosts, including Docker Desktop, count them when the kernel flushes them to disk.

Containers on the host network show no Net line: their traffic is the host's. Remote servers running an older docker-status-api send none of these figures, and their rows show only the buttons.

## Example

Example docker-compose environment block:

```yaml
environment:
  LOCAL_LABEL: nas
  REMOTE_SERVERS: windows=http://192.168.1.100:3000,pi=http://192.168.1.50:3000
  EXCLUDE_IMAGES: ghcr.io/immich-app/postgres
  EXCLUDE_NAMES: immich_postgres
  GHCR_TOKENS: ghcr.io/hwndmaster=ghp_xxx
  ENABLE_TIMING_LOGS: "1"
  INCLUDE_PRERELEASES: "0"
  REGISTRY_HTTP_TIMEOUT_MS: "4000"
  GHCR_LATEST_CHAIN_TIMEOUT_MS: "6000"
  GHCR_LATEST_CREATED_TTL_MS: "300000"
```
