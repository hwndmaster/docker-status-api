import express from "express";
import http from "http";
import https from "https";
import { execFile } from "child_process";
import { accessSync, constants as fsConstants, readFileSync } from "fs";

const app = express();
app.use(express.json());

/* ------------------------------------------------------------------ */
/*  Config from environment                                           */
/*                                                                    */
/*  LOCAL_LABEL=nas                                                   */
/*  REMOTE_SERVERS=windows=http://192.168.1.100:3000                  */
/*  EXCLUDE_IMAGES=ghcr.io/immich-app/postgres                        */
/*  EXCLUDE_NAMES=immich_postgres,some_other                          */
/*  GHCR_TOKENS=ghcr.io/hwndmaster=ghp_yourtoken                      */
/* ------------------------------------------------------------------ */

const LOCAL_LABEL = process.env.LOCAL_LABEL || "nas";

const REMOTE_SERVERS = (process.env.REMOTE_SERVERS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const eqIdx = s.indexOf("=");
    return { label: s.slice(0, eqIdx), url: s.slice(eqIdx + 1) };
  });

const EXCLUDE_IMAGES = (process.env.EXCLUDE_IMAGES || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const EXCLUDE_NAMES = (process.env.EXCLUDE_NAMES || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Tokens for private/authenticated GHCR namespaces.
// Format: "ghcr.io/owner=token,ghcr.io/owner2=token2"
const GHCR_TOKENS = (process.env.GHCR_TOKENS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .reduce((acc, s) => {
    const eqIdx = s.indexOf("=");
    acc[s.slice(0, eqIdx).toLowerCase()] = s.slice(eqIdx + 1);
    return acc;
  }, {});

console.log("Config:");
console.log(`  LOCAL_LABEL: ${LOCAL_LABEL}`);
console.log(`  REMOTE_SERVERS: ${REMOTE_SERVERS.map((s) => `${s.label}=${s.url}`).join(", ") || "None"}`);
console.log(`  EXCLUDE_IMAGES: ${EXCLUDE_IMAGES.join(", ") || "None"}`);
console.log(`  EXCLUDE_NAMES: ${EXCLUDE_NAMES.join(", ") || "None"}`);
console.log(`  GHCR_TOKENS: ${Object.keys(GHCR_TOKENS).join(", ") || "None"}`);

const ENABLE_TIMING_LOGS = process.env.ENABLE_TIMING_LOGS !== "0";

// Pre-release tags (beta / rc / alpha / preview / ...) are excluded from
// "latest" by default, so the dashboard tracks stable releases only. Set
// to 1 to track pre-releases as well. Note this only affects what we
// ADVERTISE as available: a container already running a pre-release keeps
// seeing pre-releases regardless, otherwise we'd be offering a downgrade.
const INCLUDE_PRERELEASES =
  process.env.INCLUDE_PRERELEASES === "1" ||
  process.env.INCLUDE_PRERELEASES === "true";

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const REGISTRY_HTTP_TIMEOUT_MS = parsePositiveInt(
  process.env.REGISTRY_HTTP_TIMEOUT_MS,
  4000
);
const GHCR_LATEST_CHAIN_TIMEOUT_MS = parsePositiveInt(
  process.env.GHCR_LATEST_CHAIN_TIMEOUT_MS,
  6000
);
const GHCR_LATEST_CREATED_TTL_MS = parseNonNegativeInt(
  process.env.GHCR_LATEST_CREATED_TTL_MS,
  5 * 60 * 1000
);

const HTTPS_KEEP_ALIVE_AGENT = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
});

function elapsedMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1e6;
}

function logTiming(scope, step, ms, details = "") {
  if (!ENABLE_TIMING_LOGS) return;
  const suffix = details ? ` ${details}` : "";
  console.log(`[timing] ${scope} ${step}: ${ms.toFixed(1)}ms${suffix}`);
}

console.log(`  ENABLE_TIMING_LOGS: ${ENABLE_TIMING_LOGS}`);
console.log(`  INCLUDE_PRERELEASES: ${INCLUDE_PRERELEASES}`);
console.log(`  REGISTRY_HTTP_TIMEOUT_MS: ${REGISTRY_HTTP_TIMEOUT_MS}`);
console.log(`  GHCR_LATEST_CHAIN_TIMEOUT_MS: ${GHCR_LATEST_CHAIN_TIMEOUT_MS}`);
console.log(`  GHCR_LATEST_CREATED_TTL_MS: ${GHCR_LATEST_CREATED_TTL_MS}`);

function getGhcrToken(image) {
  // Match longest prefix first, e.g. "ghcr.io/hwndmaster" before "ghcr.io"
  const lower = image.toLowerCase();
  const match = Object.keys(GHCR_TOKENS)
    .sort((a, b) => b.length - a.length)
    .find((prefix) => lower.startsWith(prefix));
  return match ? GHCR_TOKENS[match] : null;
}

function isExcluded(image, containerName) {
  // Strip digest before matching so "ghcr.io/foo/bar" matches
  // "ghcr.io/foo/bar:tag@sha256:..." correctly
  const imageNoDigest = image.split("@")[0];
  if (EXCLUDE_IMAGES.some((pattern) => imageNoDigest.includes(pattern))) return true;
  if (EXCLUDE_NAMES.some((n) => n === containerName)) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/*  Simple in-memory cache (per image, TTL = 10 min)                  */
/* ------------------------------------------------------------------ */

const tagCache = new Map();
const registryTagsInFlight = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

const ghcrLatestCreatedCache = new Map();
const ghcrLatestCreatedInFlight = new Map();

// Latest-version lookups for GHCR images (GitHub releases API / manifest
// annotations), keyed by source-repo slug or image ref.
const latestVersionCache = new Map();
const latestVersionInFlight = new Map();

// Generic TTL + in-flight-dedup + stale-on-error lookup used by the
// latest-version caches above.
async function cachedLookup(cache, inFlight, key, ttlMs, fetcher) {
  const entry = cache.get(key);
  if (entry && Date.now() < entry.expiresAt) return entry.result;
  if (inFlight.has(key)) return inFlight.get(key);

  const pending = (async () => {
    try {
      const result = await fetcher();
      cache.set(key, { result, expiresAt: Date.now() + ttlMs });
      return result;
    } catch (err) {
      if (entry) {
        console.warn(`[cache] ${key}: ${err.message}. Using stale cached value.`);
        return entry.result;
      }
      throw err;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, pending);
  return pending;
}

function getCachedTags(image) {
  const entry = tagCache.get(image);
  if (entry && Date.now() < entry.expiresAt) return entry.result;
  return undefined;
}

function setCachedTags(image, result) {
  tagCache.set(image, { result, expiresAt: Date.now() + CACHE_TTL_MS });
}

function clearCachedTags(image) {
  tagCache.delete(image);
}

function getGhcrLatestCacheKey(image) {
  return image.split("@")[0].toLowerCase();
}

function getCachedGhcrLatestCreated(cacheKey, allowExpired = false) {
  const entry = ghcrLatestCreatedCache.get(cacheKey);
  if (!entry) return undefined;
  if (Date.now() < entry.expiresAt) return entry.result;
  if (allowExpired) return entry.result;
  return undefined;
}

function setCachedGhcrLatestCreated(cacheKey, result) {
  if (GHCR_LATEST_CREATED_TTL_MS <= 0) return;
  ghcrLatestCreatedCache.set(cacheKey, {
    result,
    expiresAt: Date.now() + GHCR_LATEST_CREATED_TTL_MS,
  });
}

/* ------------------------------------------------------------------ */
/*  Docker socket                                                     */
/* ------------------------------------------------------------------ */

const DOCKER_SOCKET = "/var/run/docker.sock";

// GET helper kept for back-compat with callers that just want the parsed
// JSON body. Doesn't enforce 2xx status codes — the daemon usually returns
// JSON even for error responses, and existing callers cope.
function dockerRequest(path, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: DOCKER_SOCKET, path, method: "GET" },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Docker socket parse error: ${e.message}`));
          }
        });
      }
    );
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () =>
        req.destroy(new Error(`Docker socket timeout after ${timeoutMs}ms (${path})`))
      );
    }
    req.on("error", reject);
    req.end();
  });
}

// GET a Docker engine API path and return the raw response body as a
// Buffer (for non-JSON endpoints like /logs).
function dockerRequestRaw(path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: DOCKER_SOCKET, path, method: "GET" },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks) })
        );
      }
    );
    req.on("error", reject);
    req.end();
  });
}

// Docker's /logs endpoint returns a multiplexed stream when the container
// runs without a TTY: 8-byte frame headers (1B stream type, 3B zero, 4B
// big-endian payload size) interleaved with the payload. With a TTY it's
// plain text. Detect framing from the first header and decode accordingly.
function demuxDockerLogStream(buf) {
  const looksFramed =
    buf.length >= 8 &&
    buf[0] <= 2 &&
    buf[1] === 0 &&
    buf[2] === 0 &&
    buf[3] === 0;
  if (!looksFramed) return buf.toString("utf8");

  let out = "";
  let i = 0;
  while (i + 8 <= buf.length) {
    const size = buf.readUInt32BE(i + 4);
    out += buf.slice(i + 8, i + 8 + size).toString("utf8");
    i += 8 + size;
  }
  return out;
}
// Returns parsed JSON on success, null for empty 2xx (e.g. 204 from /start).
// Used for state-changing calls where a 304/4xx/5xx must surface as an error.
function dockerApi(method, path, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { ...extraHeaders };
    if (data !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(data);
    }

    const req = http.request(
      { socketPath: DOCKER_SOCKET, path, method, headers },
      (res) => {
        let buf = "";
        res.on("data", (chunk) => (buf += chunk));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            if (!buf) return resolve(null);
            try {
              return resolve(JSON.parse(buf));
            } catch {
              return resolve(buf);
            }
          }
          let detail = buf;
          try {
            detail = JSON.parse(buf).message || buf;
          } catch {}
          reject(
            Object.assign(
              new Error(`Docker ${method} ${path} → ${res.statusCode}: ${detail}`),
              { statusCode: res.statusCode }
            )
          );
        });
      }
    );
    req.on("error", reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

// Split an image reference into the (name, tag) pair the /images/create
// endpoint expects. Handles registries with ports correctly — e.g.
// "registry:5000/foo:1.2" → name="registry:5000/foo", tag="1.2".
function splitImageTag(image) {
  const noDigest = image.split("@")[0];
  const lastSlash = noDigest.lastIndexOf("/");
  const tagPos = noDigest.indexOf(":", lastSlash + 1);
  if (tagPos === -1) return { name: noDigest, tag: "latest" };
  return { name: noDigest.slice(0, tagPos), tag: noDigest.slice(tagPos + 1) };
}

// Build the X-Registry-Auth header value for private-registry pulls.
// Docker expects base64url(JSON) — URL-safe base64 of the credentials,
// WITH padding (some daemon versions reject the unpadded form even though
// it's technically valid base64url).
function makeRegistryAuth(image, pat) {
  if (!pat) return null;
  const serveraddress = image.startsWith("ghcr.io/") ? "ghcr.io" : null;
  if (!serveraddress) return null;
  // GHCR accepts any non-empty username paired with a PAT as password,
  // but the username most reliably understood across docker daemon
  // versions is the owner extracted from the image path.
  const owner = image.replace(/^ghcr\.io\//, "").split("/")[0] || "x-access-token";
  const auth = JSON.stringify({
    username: owner,
    password: pat,
    serveraddress,
  });
  return Buffer.from(auth)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

// Stream-pull an image via POST /images/create. The response is a stream
// of NDJSON status objects; the pull is complete when the stream closes.
// Any object with an `error` field means the pull failed even if the
// HTTP response itself was 200.
function dockerPullImage(image, registryAuth) {
  return new Promise((resolve, reject) => {
    const { name, tag } = splitImageTag(image);
    const path =
      `/images/create?fromImage=${encodeURIComponent(name)}` +
      `&tag=${encodeURIComponent(tag)}`;

    const headers = {};
    if (registryAuth) headers["X-Registry-Auth"] = registryAuth;

    const req = http.request(
      { socketPath: DOCKER_SOCKET, path, method: "POST", headers },
      (res) => {
        let buf = "";
        const events = [];
        let streamError = null;

        res.on("data", (chunk) => {
          buf += chunk.toString();
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const obj = JSON.parse(line);
              events.push(obj);
              if (obj.error) streamError = obj.error;
            } catch {
              /* ignore non-JSON lines */
            }
          }
        });
        res.on("end", () => {
          if (buf.trim()) {
            try {
              const obj = JSON.parse(buf);
              events.push(obj);
              if (obj.error) streamError = obj.error;
            } catch {}
          }

          // The /images/create endpoint can fail in two distinct ways:
          //  - HTTP 200 with an `{"error": "..."}` event somewhere in the
          //    NDJSON stream (registry-side failure surfaced through the
          //    streaming protocol — most "denied", "manifest unknown" etc.).
          //  - Non-2xx HTTP status with a single JSON body usually shaped
          //    like `{"message": "..."}` (daemon-side failure: bad auth
          //    header parsing, DNS issue, daemon config, etc.).
          // We collapse both into one error message so the caller sees
          // something useful instead of just "HTTP 500".
          const httpFailed = res.statusCode < 200 || res.statusCode >= 300;
          if (streamError || httpFailed) {
            const fromMessage = events.find((e) => e?.message)?.message;
            const detail =
              streamError ||
              fromMessage ||
              (events.length
                ? JSON.stringify(events.slice(-3))
                : "<empty body>");
            return reject(
              new Error(
                `Pull failed for ${image} (HTTP ${res.statusCode}): ${detail}`
              )
            );
          }
          resolve(events);
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/*  Generic HTTPS GET helper                                          */
/* ------------------------------------------------------------------ */

function httpsGet(url, headers = {}, timeoutMs = REGISTRY_HTTP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const options = new URL(url);
    options.headers = { "User-Agent": "docker-status-api/1.0", ...headers };
    options.agent = HTTPS_KEEP_ALIVE_AGENT;

    const req = https.get(options, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return httpsGet(res.headers.location, headers, timeoutMs)
            .then(resolve)
            .catch(reject);
        }
        if (res.statusCode === 401) {
          reject(new Error(`HTTP 401 - auth required (${url})`));
          res.resume();
          return;
        }
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data), headers: res.headers });
          } catch (e) {
            reject(new Error(`JSON parse error for ${url}: ${e.message}`));
          }
        });
      });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTPS timeout after ${timeoutMs}ms (${url})`));
    });
    req.on("error", reject);
  });
}

/* ------------------------------------------------------------------ */
/*  Generic HTTP helpers (for proxying /update and /logs)             */
/* ------------------------------------------------------------------ */

function httpGetJson(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "GET",
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch (e) {
            reject(new Error(`JSON parse error: ${e.message}`));
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error(`Timeout requesting ${url}`));
    });
    req.on("error", reject);
    req.end();
  });
}

function httpPost(url, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch (e) {
            reject(new Error(`JSON parse error: ${e.message}`));
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error(`Timeout proxying update request to ${url}`));
    });
    req.on("error", reject);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/*  Docker Hub                                                        */
/* ------------------------------------------------------------------ */

// Returns [{ name, digest }] where `digest` is the manifest-list digest
// the tag points to (or null if the registry didn't supply one). The
// digest is what we match against the local image's RepoDigest to refine
// installed-version detection — see findCurrentVersionByDigest.
async function fetchDockerHubTags(repo, name) {
  const url = `https://hub.docker.com/v2/repositories/${repo}/${name}/tags?page_size=100&ordering=last_updated`;
  const { body } = await httpsGet(url);
  if (!Array.isArray(body.results)) return [];
  return body.results.map((t) => ({ name: t.name, digest: t.digest || null }));
}

/* ------------------------------------------------------------------ */
/*  GHCR                                                              */
/* ------------------------------------------------------------------ */

// Get an anonymous pull token for public GHCR repos.
async function fetchGhcrAnonToken(repo, name, timeoutMs = REGISTRY_HTTP_TIMEOUT_MS) {
  const url = `https://ghcr.io/token?scope=repository:${repo}/${name}:pull&service=ghcr.io`;
  const { body } = await httpsGet(url, {}, timeoutMs);
  return body.token || body.access_token || null;
}

// Get a Bearer token using a PAT (for private repos or manifest access).
// GHCR accepts PATs as password in Basic auth to exchange for a Bearer token.
async function fetchGhcrBearerToken(
  repo,
  name,
  pat,
  timeoutMs = REGISTRY_HTTP_TIMEOUT_MS
) {
  const url = `https://ghcr.io/token?scope=repository:${repo}/${name}:pull&service=ghcr.io`;
  const basic = Buffer.from(`x-access-token:${pat}`).toString("base64");
  const { body } = await httpsGet(
    url,
    { Authorization: `Basic ${basic}` },
    timeoutMs
  );
  return body.token || body.access_token || null;
}

// GHCR's tags/list is unusable for "what's the newest version": it
// paginates in insertion order (oldest first) and repos that tag every
// commit (immich: 100k+ tags) would need a ~150-request walk to reach the
// newest tags. Instead, the latest version for a GHCR image comes from:
//   1. The GitHub releases API of the image's source repo (from the
//      org.opencontainers.image.source label) — one request, and immich's
//      two containers share the same repo so they share one lookup.
//   2. Fallback: the org.opencontainers.image.version annotation on the
//      remote manifest of the tag we'd pull. This is the newest build OF
//      THAT TAG (e.g. "v2" → "v2.7.5"), so it misses newer major series,
//      but it needs no GitHub release to exist.

// "https://github.com/owner/repo[/...]" → "owner/repo", else null.
function parseGitHubRepo(sourceUrl) {
  if (!sourceUrl) return null;
  try {
    const u = new URL(sourceUrl);
    if (u.hostname !== "github.com" && u.hostname !== "www.github.com") return null;
    const [owner, repo] = u.pathname.replace(/^\//, "").split("/");
    if (!owner || !repo) return null;
    return `${owner}/${repo.replace(/\.git$/, "")}`;
  } catch {
    return null;
  }
}

// Latest (non-prerelease, non-draft) release tag of a GitHub repo, or null
// when the repo has no releases. Anonymous rate limit is 60/hr — fine with
// the 10-minute per-repo cache, and cachedLookup falls back to the stale
// value if we do get throttled.
async function fetchGitHubLatestReleaseTag(repoSlug) {
  const { status, body } = await httpsGet(
    `https://api.github.com/repos/${repoSlug}/releases/latest`,
    { Accept: "application/vnd.github+json" }
  );
  if (status === 404) return null; // repo has no releases
  if (status !== 200) {
    throw new Error(`GitHub releases API for ${repoSlug} returned HTTP ${status}`);
  }
  const tag = body?.tag_name;
  if (!tag || guessTagPattern(tag) === "unknown") return null;
  // /releases/latest already skips releases FLAGGED as pre-release, but
  // plenty of maintainers publish "v2.0.0-rc1" as a full release without
  // ticking that box, so screen the tag name too. This endpoint can never
  // return a pre-release channel anyway, so nothing is lost by filtering
  // here rather than per-container.
  if (isPreRelease(tag)) return null;
  return tag;
}

// Version annotation + manifest digest of one specific remote GHCR tag.
// The digest is the same one RepoDigests records locally after a pull, so
// comparing them tells whether pulling this tag would download anything.
async function fetchGhcrManifestInfo(repo, name, tag, pat) {
  const token = pat
    ? await fetchGhcrBearerToken(repo, name, pat)
    : await fetchGhcrAnonToken(repo, name);
  if (!token) throw new Error(`Could not get GHCR token for ${repo}/${name}`);

  const accept = [
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
  ].join(",");

  const { status, body, headers } = await httpsGet(
    `https://ghcr.io/v2/${repo}/${name}/manifests/${encodeURIComponent(tag)}`,
    { Authorization: `Bearer ${token}`, Accept: accept }
  );
  if (status !== 200) return null;

  let version = body?.annotations?.["org.opencontainers.image.version"] || null;
  if (
    version &&
    (NON_VERSION_TAGS.has(version.toLowerCase()) ||
      guessTagPattern(version) === "unknown")
  ) {
    version = null;
  }
  return { version, digest: headers?.["docker-content-digest"] || null };
}

async function getGhcrManifestInfoCached(image, pat) {
  const { repo, name } = parseGhcrImage(image);
  const tag = extractTag(image);
  return cachedLookup(
    latestVersionCache,
    latestVersionInFlight,
    `ghcr-manifest:${repo}/${name}:${tag}`,
    CACHE_TTL_MS,
    () => fetchGhcrManifestInfo(repo, name, tag, pat)
  );
}

function getGitHubLatestReleaseTagCached(sourceUrl) {
  const repoSlug = parseGitHubRepo(sourceUrl);
  if (!repoSlug) return null;
  return cachedLookup(
    latestVersionCache,
    latestVersionInFlight,
    `github-release:${repoSlug}`,
    CACHE_TTL_MS,
    () => fetchGitHubLatestReleaseTag(repoSlug)
  );
}

// Resolve the latest available version for a GHCR image. Returns a version
// string or null when nothing trustworthy was found.
async function getGhcrLatestVersion(image, sourceUrl, pat, allowPrerelease = false) {
  const releaseTag = await getGitHubLatestReleaseTagCached(sourceUrl);
  if (releaseTag) return releaseTag;

  // Manifest-annotation fallback. Filtered here rather than inside
  // fetchGhcrManifestInfo because that result is cached and shared with the
  // digest check, which must stay independent of the pre-release policy.
  const info = await getGhcrManifestInfoCached(image, pat);
  const version = info?.version || null;
  if (version && !allowPrerelease && isPreRelease(version)) return null;
  return version;
}

// Names a GHCR build that carries no version label: the source repo's
// latest release, when the image repo has that release as a tag on exactly
// this digest (metube tags every release), else null.
async function findGhcrReleaseTagForDigest(image, sourceUrl, pat, digest) {
  const releaseTag = await getGitHubLatestReleaseTagCached(sourceUrl);
  if (!releaseTag) return null;
  const { repo, name } = parseGhcrImage(image);
  const info = await getGhcrManifestInfoCached(`ghcr.io/${repo}/${name}:${releaseTag}`, pat);
  return info?.digest === digest ? releaseTag : null;
}

// Fetch the creation timestamp of the remote manifest of `tag` from GHCR.
// Returns ISO 8601 truncated to seconds (e.g. "2026-05-07T09:06:30") or null.
// Used for date-based images (e.g. personal repos without semver tags) where
// multiple builds per day need to be distinguishable.
//
// Resolution order:
//   1. OCI annotation on the manifest (cheap; depends on build pipeline)
//   2. `created` field inside the image's config blob (always set by buildkit)
async function fetchGhcrLatestCreated(
  repo,
  name,
  tag,
  pat,
  timeoutMs = GHCR_LATEST_CHAIN_TIMEOUT_MS
) {
  const startedAt = Date.now();
  const remainingMs = () => {
    const left = timeoutMs - (Date.now() - startedAt);
    if (left <= 0) {
      throw new Error(
        `GHCR latest check timed out for ${repo}/${name} after ${timeoutMs}ms`
      );
    }
    return left;
  };

  const token = pat
    ? await fetchGhcrBearerToken(repo, name, pat, remainingMs())
    : await fetchGhcrAnonToken(repo, name, remainingMs());
  if (!token) throw new Error(`Could not get GHCR token for ${repo}/${name}`);

  // Accept both single image manifests AND image indexes (multi-arch lists),
  // otherwise multi-arch images return 404 with the wrong Accept header.
  const acceptManifest = [
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
  ].join(",");

  const manifestUrl = `https://ghcr.io/v2/${repo}/${name}/manifests/${encodeURIComponent(tag)}`;
  const { body: top } = await httpsGet(manifestUrl, {
    Authorization: `Bearer ${token}`,
    Accept: acceptManifest,
  }, remainingMs());

  // If we got back a manifest list / image index, follow it to one
  // platform-specific manifest before reading any annotations or the config.
  let manifest = top;
  if (Array.isArray(top?.manifests) && top.manifests.length > 0) {
    const pick =
      top.manifests.find(
        (m) =>
          m.platform &&
          m.platform.os === "linux" &&
          m.platform.architecture === "amd64"
      ) ||
      top.manifests.find(
        (m) => m.platform && m.platform.architecture && m.platform.architecture !== "unknown"
      ) ||
      top.manifests[0];

    const { body: inner } = await httpsGet(
      `https://ghcr.io/v2/${repo}/${name}/manifests/${pick.digest}`,
      { Authorization: `Bearer ${token}`, Accept: acceptManifest },
      remainingMs()
    );
    manifest = inner;
  }

  // 1) OCI annotation on the image manifest (cheapest path).
  const annotation = manifest?.annotations?.["org.opencontainers.image.created"];
  if (annotation) return annotation.slice(0, 19);

  // 2) Fetch the config blob — its `created` field is set by Docker buildkit
  //    on every build, so this is the reliable fallback.
  const configDigest = manifest?.config?.digest;
  if (!configDigest) return null;

  const { body: config } = await httpsGet(
    `https://ghcr.io/v2/${repo}/${name}/blobs/${configDigest}`,
    { Authorization: `Bearer ${token}`, Accept: "application/vnd.oci.image.config.v1+json,application/vnd.docker.container.image.v1+json,application/json" },
    remainingMs()
  );

  const created =
    config?.created ||
    config?.config?.Labels?.["org.opencontainers.image.created"] ||
    null;

  return created ? created.slice(0, 19) : null;
}

async function getGhcrLatestCreatedCached(image, repo, name, pat) {
  const cacheKey = getGhcrLatestCacheKey(image);

  const cached = getCachedGhcrLatestCreated(cacheKey);
  if (cached !== undefined) {
    return { value: cached, source: "cache" };
  }

  if (ghcrLatestCreatedInFlight.has(cacheKey)) {
    return ghcrLatestCreatedInFlight.get(cacheKey);
  }

  const pending = (async () => {
    try {
      const value = await fetchGhcrLatestCreated(
        repo,
        name,
        extractTag(image),
        pat,
        GHCR_LATEST_CHAIN_TIMEOUT_MS
      );
      setCachedGhcrLatestCreated(cacheKey, value);
      return { value, source: "remote" };
    } catch (err) {
      const stale = getCachedGhcrLatestCreated(cacheKey, true);
      if (stale !== undefined) {
        console.warn(
          `[ghcr-cache] ${repo}/${name}: ${err.message}. Using stale cached value.`
        );
        return { value: stale, source: "stale-cache" };
      }
      throw err;
    } finally {
      ghcrLatestCreatedInFlight.delete(cacheKey);
    }
  })();

  ghcrLatestCreatedInFlight.set(cacheKey, pending);
  return pending;
}

/* ------------------------------------------------------------------ */
/*  Version helpers                                                   */
/* ------------------------------------------------------------------ */

function extractTag(image) {
  const withoutHost = image.replace(/^[a-zA-Z0-9._-]+\.[a-zA-Z]{2,}(:[0-9]+)?\//, "");
  const withoutDigest = withoutHost.split("@")[0];
  const colonIdx = withoutDigest.lastIndexOf(":");
  return colonIdx !== -1 ? withoutDigest.slice(colonIdx + 1) : "latest";
}

function hasDigest(image) {
  return image.includes("@sha256:");
}

const NON_VERSION_TAGS = new Set([
  "latest", "nightly", "dev", "beta", "test", "rc",
  "stable", "edge", "main", "master", "release",
]);

const ARCH_KEYWORDS = ["amd64", "arm64", "arm", "386", "s390x", "ppc64"];
const VARIANT_KEYWORDS = ["alpine", "slim", "bullseye", "bookworm", "buster", "windowsservercore"];

function isVersionTag(tag) {
  const lower = tag.toLowerCase();
  if (NON_VERSION_TAGS.has(lower)) return false;
  if (ARCH_KEYWORDS.some((k) => lower.includes(k))) return false;
  if (VARIANT_KEYWORDS.some((k) => lower.includes(k))) return false;
  // Nightly builds: 10.11.8.20260405-192842
  if (/\.\d{8}/.test(tag)) return false;
  // Standalone date-based: 20260504, 2026050406
  if (/^\d{8,}/.test(tag)) return false;
  // PR/branch builds: pr-1543, build-123
  if (/^[a-zA-Z]{2,}-\d/.test(tag)) return false;
  return /\d/.test(tag);
}

// Pre-release / preview markers, matched as a delimited token so
// "1.2.3-beta.1", "2.0.0rc1", "4.1_alpha" and "3.0.0-preview.2" are all
// caught, while stable builds that merely contain those letters are not
// ("2.0.0-ls142", "1.2.3-alpine", "1.0.0-devel"). Longer alternatives are
// listed before their prefixes so "preview" wins over "pre".
//
// Deliberately NOT folded into isVersionTag(): that predicate also decides
// which tag names describe the INSTALLED image, and a container actually
// running a beta must keep reporting that beta as its current version.
const PRERELEASE_RE =
  /(?:^|[-._+]|\d)(alpha|beta|rc|preview|pre|canary|nightly|snapshot|dev|unstable|experimental|insiders?|eap)(?![a-z])/i;

function isPreRelease(tag) {
  return typeof tag === "string" && PRERELEASE_RE.test(tag);
}

// Whether pre-release versions should be offered for a container whose
// installed version is `installedVersion`. Someone already on a
// pre-release stays on that channel — hiding them there would advertise
// the older stable release as an "update", i.e. a silent downgrade.
function allowsPrerelease(installedVersion) {
  return INCLUDE_PRERELEASES || isPreRelease(installedVersion);
}

function normalizeTag(tag) {
  return tag.replace(/^v/, "");
}

function parseVersion(tag) {
  return normalizeTag(tag)
    .split(/[.\-_]/)
    .map((n) => parseInt(n, 10))
    .filter((n) => !Number.isNaN(n));
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na !== nb) return nb - na;
  }
  return 0;
}

function guessTagPattern(tag) {
  const normalized = normalizeTag(tag);
  if (/^\d{8,}/.test(normalized)) return "datebased";
  if (/^\d+\.\d+/.test(normalized)) return "semver";
  if (/^\d+$/.test(normalized)) return "semver";
  return "unknown";
}

/* ------------------------------------------------------------------ */
/*  Image parsing                                                     */
/* ------------------------------------------------------------------ */

function detectRegistry(image) {
  if (image.startsWith("ghcr.io/")) return "ghcr";
  if (image.startsWith("docker.io/")) return "dockerhub";
  return "dockerhub";
}

function parseDockerHubImage(image) {
  const stripped = image.replace(/^docker\.io\//, "");
  const imageNoTag = stripped.split(":")[0].split("@")[0];
  const parts = imageNoTag.split("/");
  if (parts.length === 1) return { repo: "library", name: parts[0] };
  return { repo: parts.slice(0, -1).join("/"), name: parts[parts.length - 1] };
}

function parseGhcrImage(image) {
  const withoutHost = image.replace("ghcr.io/", "").split(":")[0].split("@")[0];
  const parts = withoutHost.split("/");
  return { repo: parts.slice(0, -1).join("/"), name: parts[parts.length - 1] };
}

/* ------------------------------------------------------------------ */
/*  Image labels + creation date fallback                             */
/* ------------------------------------------------------------------ */

async function getImageInfo(imageId) {
  try {
    return await dockerRequest(`/images/${encodeURIComponent(imageId)}/json`);
  } catch {
    return null;
  }
}

function sanitizeHttpUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function hasCustomRegistryPrefix(image) {
  const noDigest = image.split("@")[0];
  const firstSlash = noDigest.indexOf("/");
  if (firstSlash === -1) return false;

  const firstSegment = noDigest.slice(0, firstSlash);
  if (firstSegment === "docker.io" || firstSegment === "index.docker.io") {
    return false;
  }

  return (
    firstSegment.includes(".") ||
    firstSegment.includes(":") ||
    firstSegment === "localhost"
  );
}

function guessGitHubSourceFromImage(image) {
  if (image.startsWith("ghcr.io/")) {
    const { repo, name } = parseGhcrImage(image);
    if (!repo || !name) return null;
    return `https://github.com/${repo}/${name}`;
  }

  if (hasCustomRegistryPrefix(image)) return null;

  const { repo, name } = parseDockerHubImage(image);
  if (!repo || repo === "library" || !name) return null;
  return `https://github.com/${repo}/${name}`;
}

function extractSourceUrlFromImageInfo(imageInfo, image) {
  const labels = imageInfo?.Config?.Labels ?? {};
  const candidates = [
    labels["org.opencontainers.image.source"],
    labels["org.label-schema.vcs-url"],
    labels["org.opencontainers.image.url"],
    labels["org.label-schema.url"],
  ];

  for (const candidate of candidates) {
    const safe = sanitizeHttpUrl(candidate);
    if (safe) return safe;
  }

  return guessGitHubSourceFromImage(image);
}

function extractVersionFromLabels(imageInfo, skipOciVersion = false) {
  const labels = imageInfo?.Config?.Labels ?? {};
  const version = skipOciVersion
    ? labels["org.label-schema.version"] || labels["version"] || null
    : labels["org.opencontainers.image.version"] ||
      labels["org.label-schema.version"] ||
      labels["version"] ||
      null;
  // Ignore label if author wrote "latest" or similar as version
  if (version && NON_VERSION_TAGS.has(version.toLowerCase())) return null;
  // Some images ship garbage in the version label (e.g. lissy93/
  // networking-toolbox publishes "ghcr.io-lissy93-networking-toolbox-latest").
  // Only trust values that actually look like a version — semver-ish or
  // date-based, i.e. starting with digits after an optional "v".
  if (version && guessTagPattern(version) === "unknown") return null;
  return version;
}

// Fallback: use image creation timestamp as version, truncated to seconds
// (e.g. "2026-04-28T19:05:54"). Truncating to the date alone collapses
// multiple same-day builds to the same version, which makes them look
// identical in the UI and breaks the "is the remote newer?" comparison.
// Useful for projects like metube — and any private repo that ships
// multiple builds per day under :latest — where date-based tags are used
// but no semver label is set.
function extractCreatedFromImageInfo(imageInfo) {
  const created = imageInfo?.Created; // e.g. "2026-04-28T19:05:54.350040342Z"
  if (!created) return null;
  return created.slice(0, 19); // → "2026-04-28T19:05:54"
}

function extractComposeDir(containerLabels, imageInfo) {
  const imageLabels = imageInfo?.Config?.Labels ?? {};

  // 1) Explicit override label. Set on the container (preferred, via
  //    `services.X.labels` in compose) or baked into the image. This wins
  //    over the standard compose label, because the whole point of adding
  //    the override is to provide a path that THIS container can chdir
  //    into — typically a Linux-form path like "/c/Docker/foo" — instead
  //    of the host-native "C:\\Docker\\foo" that Compose v2 records.
  const override =
    containerLabels?.["com.docker-status-api.compose-dir"] ||
    imageLabels["com.docker-status-api.compose-dir"];
  if (override) return override;

  // 2) Standard compose label — present on all compose containers, but
  //    written in host-native form (e.g. "C:\\Docker\\foo" on Windows),
  //    which is generally not directly usable as cwd from inside this
  //    Linux container. Prefer the override above when paths need
  //    translating.
  return containerLabels?.["com.docker.compose.project.working_dir"] || null;
}

/* ------------------------------------------------------------------ */
/*  Tag resolution                                                    */
/* ------------------------------------------------------------------ */

// Fetch (and cache) the registry's tag list for a Docker Hub image as
// [{ name, digest }]. GHCR images don't use this — their latest version
// comes from getGhcrLatestVersion (see the comment there for why).
// Caching is per image because different tag lookups for the same image
// (latest-detection, current-version refinement) can share the same
// fetched list.
async function getRegistryTags(image) {
  if (hasDigest(image)) return [];

  const cached = getCachedTags(image);
  if (cached !== undefined) return cached;

  if (registryTagsInFlight.has(image)) {
    return registryTagsInFlight.get(image);
  }

  const pending = (async () => {
    const { repo, name } = parseDockerHubImage(image);
    const tags = await fetchDockerHubTags(repo, name);
    setCachedTags(image, tags);
    return tags;
  })();

  registryTagsInFlight.set(image, pending);
  try {
    return await pending;
  } finally {
    registryTagsInFlight.delete(image);
  }
}

// Pure: pick the highest-versioned tag that matches the same versioning
// pattern as the installed one (so we don't compare 1.2.3 to 20240501).
function findLatestVersionTag(tags, installedVersion, allowPrerelease = false) {
  const pattern = guessTagPattern(installedVersion);
  const candidates = tags
    .filter((t) => isVersionTag(t.name))
    // Without this, "1.2.3-beta.1" parses to [1,2,3,1] and outranks the
    // stable [1,2,3] it precedes.
    .filter((t) => allowPrerelease || !isPreRelease(t.name))
    .filter((t) => pattern === "unknown" || guessTagPattern(t.name) === pattern)
    .map((t) => t.name)
    // Tie-break equal versions by shorter name so the plain tag wins over
    // suffixed variants ("v3.0.1" over "v3.0.1-cuda" / "v3.0.1-rocm").
    .sort((a, b) => compareVersions(a, b) || a.length - b.length);
  return candidates.length > 0 ? candidates[0] : null;
}

// Read the local image's manifest-list (or per-platform manifest) digest
// out of `RepoDigests`. That's the same digest a registry exposes per
// tag, so it's the linker between "what we have on disk" and "which tag
// names point to it".
function extractRepoDigest(imageInfo, image) {
  const repoDigests = imageInfo?.RepoDigests || [];
  if (repoDigests.length === 0) return null;

  // Strip tag and digest off the image reference to get just the repo.
  const noDigest = image.split("@")[0];
  const lastSlash = noDigest.lastIndexOf("/");
  const colonAfterSlash = noDigest.indexOf(":", lastSlash + 1);
  const repo = colonAfterSlash === -1 ? noDigest : noDigest.slice(0, colonAfterSlash);

  const match = repoDigests.find((rd) => rd.startsWith(repo + "@")) || repoDigests[0];
  const atPos = match.lastIndexOf("@");
  return atPos !== -1 ? match.slice(atPos + 1) : null;
}

// Pure: from a list of tags with digests, return the most specific
// version-shaped tag that points to `localDigest`. "Most specific" =
// most version components (e.g. "4.0.6" beats "4.0" beats "4"); on a
// tie, the longer string (so "v4.0.6" beats "4.0.6" only if a maintainer
// publishes both, which is fine — they're equivalent labels for us).
//
// Returns null when the registry didn't expose digests (GHCR), the local
// image has no RepoDigest (locally-built), or no matching tag exists.
function findCurrentVersionByDigest(tags, localDigest) {
  if (!localDigest) return null;

  const matches = tags.filter(
    (t) => t.digest && t.digest === localDigest && isVersionTag(t.name)
  );
  if (matches.length === 0) return null;

  matches.sort((a, b) => {
    const lenA = parseVersion(a.name).length;
    const lenB = parseVersion(b.name).length;
    if (lenA !== lenB) return lenB - lenA;
    return b.name.length - a.name.length;
  });
  return matches[0].name;
}

/* ------------------------------------------------------------------ */
/*  Container resource usage (CPU + memory)                           */
/* ------------------------------------------------------------------ */

// CPU% needs two readings. A plain stats?stream=false call gets its
// baseline by blocking until the daemon's next 1 s collection tick — 1-2 s
// per container, measured. Two one-shot readings (~50 ms each) taken this
// far apart give the same figure in a fraction of the time.
const CPU_SAMPLE_WINDOW_MS = 500;
const STATS_TIMEOUT_MS = 3000;

// Host RAM, fetched once. With no memory limit set, the daemon reports the
// host total as the container's limit, so this tells the two cases apart.
let hostMemTotalPromise = null;

function getHostMemTotal() {
  if (!hostMemTotalPromise) {
    hostMemTotalPromise = dockerRequest("/info", STATS_TIMEOUT_MS)
      .then((info) => info?.MemTotal || null)
      .catch(() => {
        hostMemTotalPromise = null; // retry on the next request
        return null;
      });
  }
  return hostMemTotalPromise;
}

function sampleContainerStats(id) {
  return dockerRequest(
    `/containers/${id}/stats?stream=false&one-shot=true`,
    STATS_TIMEOUT_MS
  );
}

// When the container last started, in ms. Its disk, network and CPU counters
// all restart from zero then, so this is what turns them into per-day
// averages. Null on any failure: the totals are worth showing without it.
async function getStartedAt(id) {
  try {
    const info = await dockerRequest(`/containers/${id}/json`, STATS_TIMEOUT_MS);
    const t = Date.parse(info?.State?.StartedAt);
    // A never-started container reports 0001-01-01.
    return Number.isFinite(t) && t > 0 ? t : null;
  } catch {
    return null;
  }
}

// Bytes the container's processes read from and wrote to block devices since
// it started, summed over devices. cgroup v1 names the operations "Read" and
// "Write" next to "Sync", "Async" and "Total"; cgroup v2 says "read" and
// "write". Null when the daemon reports no block I/O accounting at all.
function blkioTotals(blkio) {
  const entries = blkio?.io_service_bytes_recursive;
  if (!Array.isArray(entries)) return null;
  let read = 0;
  let write = 0;
  for (const e of entries) {
    const op = typeof e?.op === "string" ? e.op.toLowerCase() : "";
    if (op === "read") read += e.value || 0;
    else if (op === "write") write += e.value || 0;
  }
  return { read, write };
}

// Bytes received and sent on all of the container's interfaces since it
// started. Null for host-network containers: their traffic is the host's.
function networkTotals(networks) {
  const ifaces =
    networks && typeof networks === "object" ? Object.values(networks) : [];
  if (!ifaces.length) return null;
  return {
    rx: ifaces.reduce((a, n) => a + (n?.rx_bytes || 0), 0),
    tx: ifaces.reduce((a, n) => a + (n?.tx_bytes || 0), 0),
  };
}

// CPU + memory of a running container, computed the way `docker stats`
// does. Returns null for non-running containers or when the daemon has no
// figures (e.g. memory accounting disabled in the kernel, as on stock
// Raspberry Pi OS). Never throws: resource usage must not fail the version
// check it rides along with.
async function getContainerStats(c) {
  if (c.State !== "running") return null;
  try {
    const first = await sampleContainerStats(c.Id);
    await new Promise((r) => setTimeout(r, CPU_SAMPLE_WINDOW_MS));
    const [second, hostMem, startedAt] = await Promise.all([
      sampleContainerStats(c.Id),
      getHostMemTotal(),
      getStartedAt(c.Id),
    ]);

    const mem = second?.memory_stats;
    if (!mem?.usage) return null;
    // Subtract reclaimable page cache (cgroup v1 key first, then v2) —
    // raw usage makes databases and media servers look like they hold
    // most of the host's RAM.
    const st = mem.stats || {};
    const cache =
      [st.total_inactive_file, st.inactive_file].find(
        (v) => v !== undefined && v < mem.usage
      ) ?? 0;

    const now = second.cpu_stats;
    const then = first?.cpu_stats;
    const onlineCpus =
      now?.online_cpus || now?.cpu_usage?.percpu_usage?.length || null;
    const systemDelta =
      (now?.system_cpu_usage ?? 0) - (then?.system_cpu_usage ?? 0);
    // 100% = one full core, the same convention as `docker stats`.
    const cpuPercent =
      then?.system_cpu_usage && onlineCpus && systemDelta > 0
        ? Math.max(
            0,
            ((now.cpu_usage.total_usage - then.cpu_usage.total_usage) /
              systemDelta) *
              onlineCpus *
              100
          )
        : null;

    // Cumulative since the container started: what it has cost so far, as
    // opposed to the CPU% snapshot above. The dashboard divides by uptime for
    // per-day averages.
    const disk = blkioTotals(second.blkio_stats);
    const net = networkTotals(second.networks);
    const cpuNs = now?.cpu_usage?.total_usage;
    // `read` is the daemon's sample time; fall back to ours if it's unset.
    const readAt = Date.parse(second.read);
    const sampledAt = readAt > 0 ? readAt : Date.now();
    const uptimeSeconds =
      startedAt && sampledAt > startedAt
        ? Math.round((sampledAt - startedAt) / 1000)
        : null;

    return {
      cpuPercent: cpuPercent === null ? null : Math.round(cpuPercent * 100) / 100,
      onlineCpus,
      memUsedBytes: mem.usage - cache,
      // Only sent for a real limit — that's what makes a container OOM-prone.
      ...(hostMem && mem.limit < hostMem && { memLimitBytes: mem.limit }),
      ...(uptimeSeconds && { uptimeSeconds }),
      ...(typeof cpuNs === "number" && { cpuSeconds: Math.round(cpuNs / 1e9) }),
      ...(disk && { diskReadBytes: disk.read, diskWriteBytes: disk.write }),
      ...(net && { netRxBytes: net.rx, netTxBytes: net.tx }),
    };
  } catch (e) {
    console.warn(`[stats] ${c.Names[0].replace(/^\//, "")}: ${e.message}`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Core: resolve one raw Docker container object → our format        */
/* ------------------------------------------------------------------ */

async function resolveContainer(c, onTiming = null) {
  const name = c.Names[0].replace(/^\//, "");
  const image = c.Image;
  const tagVersion = extractTag(image);
  const pat = getGhcrToken(image);
  const containerStart = process.hrtime.bigint();

  const recordTiming = (stage, ms, details = "") => {
    if (typeof onTiming === "function") {
      onTiming({ name, image, stage, ms, details });
    }
    const detailPrefix = `image=${image}`;
    const detailText = details ? `${detailPrefix} ${details}` : detailPrefix;
    logTiming(`[resolve:${name}]`, stage, ms, detailText);
  };

  console.log(`[resolve] ${name}: image=${image}, tagVersion=${tagVersion}, isVersionTag=${isVersionTag(tagVersion)}`);

  // Sampled concurrently with the version check below so the two overlap.
  // With warm registry caches the sampling window is the longer of the two.
  const statsStart = process.hrtime.bigint();
  const statsPending = getContainerStats(c).then((stats) => {
    recordTiming("container-stats", elapsedMs(statsStart));
    return stats;
  });

  const inspectStart = process.hrtime.bigint();
  const imageInfo = await getImageInfo(c.ImageID);
  recordTiming("inspect-image", elapsedMs(inspectStart));

  const sourceStart = process.hrtime.bigint();
  const sourceUrl = extractSourceUrlFromImageInfo(imageInfo, image);
  recordTiming("extract-source-url", elapsedMs(sourceStart));

  // Anything referenced by tag can be updated (see /update). Digest-pinned
  // images can't be (nothing newer to pull for an immutable reference),
  // and neither can non-running containers — both update paths only touch
  // what's running.
  const updatable =
    !image.startsWith("sha256:") &&
    !image.includes("@sha256:") &&
    c.State === "running";

  let installedVersion = tagVersion;
  let installedFromCreated = false;
  const installedVersionStart = process.hrtime.bigint();

  if (!isVersionTag(tagVersion)) {
    console.log(`[resolve] ${name}: created=${imageInfo?.Created}, labels=${JSON.stringify(imageInfo?.Config?.Labels)}`);

    // For GHCR images with a PAT, skip org.opencontainers.image.version —
    // these repos often carry a base image version (e.g. "24.04") rather
    // than the actual app version. Fall straight through to timestamp-based.
    const skipOci = image.startsWith("ghcr.io/") && pat !== null;
    const labelVersion = extractVersionFromLabels(imageInfo, skipOci);

    if (labelVersion) {
      installedVersion = labelVersion;
      console.log(`[resolve] ${name}: installedVersion=${installedVersion} (from label)`);
    } else {
      const createdVersion = extractCreatedFromImageInfo(imageInfo);
      console.log(`[resolve] ${name}: createdVersion=${createdVersion}`);
      if (createdVersion) {
        installedVersion = createdVersion;
        installedFromCreated = true;
        console.log(`[resolve] ${name}: installedVersion=${installedVersion} (from creation timestamp)`);
      }
    }
  } else {
    // The tag is version-shaped but may be a coarse rolling tag — immich
    // publishes "v2" that tracks the whole major series. When the image's
    // version label refines the tag (label "v2.7.5" for tag "v2", i.e.
    // same version prefix with more components), prefer the label.
    const skipOci = image.startsWith("ghcr.io/") && pat !== null;
    const labelVersion = extractVersionFromLabels(imageInfo, skipOci);
    if (
      labelVersion &&
      normalizeTag(labelVersion).startsWith(normalizeTag(tagVersion) + ".")
    ) {
      installedVersion = labelVersion;
      console.log(`[resolve] ${name}: refined tag ${tagVersion} → ${installedVersion} via version label`);
    }
  }
  recordTiming(
    "resolve-installed-version",
    elapsedMs(installedVersionStart),
    `installed=${installedVersion} fromCreated=${installedFromCreated}`
  );

  let latestVersion = installedVersion;
  let updateAvailable = false;
  // Whether pulling the container's OWN tag would fetch a newer image —
  // that's what the /update endpoint actually does. Distinct from
  // updateAvailable: a container pinned to "v2" can't reach v3.0.1 by
  // pulling; that needs a tag change in the compose file. null = unknown
  // (falls back to updateAvailable in the response).
  let pullUpdateAvailable = null;
  let error = null;

  try {
    if (installedFromCreated && image.startsWith("ghcr.io/") && pat) {
      const remoteCreatedStart = process.hrtime.bigint();
      // Timestamp-based GHCR image with PAT — compare manifest creation timestamp
      const { repo, name: imgName } = parseGhcrImage(image);
      const { value: remoteCreated, source } = await getGhcrLatestCreatedCached(
        image,
        repo,
        imgName,
        pat
      );
      recordTiming(
        "fetch-ghcr-latest-created",
        elapsedMs(remoteCreatedStart),
        `source=${source}`
      );
      console.log(`[resolve] ${name}: remoteCreated=${remoteCreated}, installedCreated=${installedVersion}`);
      if (remoteCreated) {
        latestVersion = remoteCreated;
        // ISO 8601 strings sort lexicographically, so > works as expected.
        updateAvailable = remoteCreated > installedVersion;
      }
    } else if (!hasDigest(image) && detectRegistry(image) === "ghcr") {
      // GHCR: tag listing is impractical (see getGhcrLatestVersion), so
      // the latest version comes from the source repo's GitHub releases,
      // falling back to the remote manifest's version annotation.
      if (!installedFromCreated) {
        const ghcrLatestStart = process.hrtime.bigint();
        const latest = await getGhcrLatestVersion(
          image,
          sourceUrl,
          pat,
          allowsPrerelease(installedVersion)
        );
        recordTiming("fetch-ghcr-latest-version", elapsedMs(ghcrLatestStart));
        console.log(`[resolve] ${name}: ghcrLatest=${latest}, installed=${installedVersion}`);

        const installedPattern = guessTagPattern(installedVersion);
        if (
          latest &&
          (installedPattern === "unknown" || guessTagPattern(latest) === installedPattern)
        ) {
          latestVersion = latest;
          // Strictly newer only — a source repo's release can briefly lag
          // the images (or describe a different component), and "different"
          // must not read as "update available" here.
          updateAvailable = compareVersions(latest, installedVersion) < 0;
        }
      }

      // Same-tag pull check: compare the local image digest against the
      // remote manifest digest of the tag we'd pull.
      const digestStart = process.hrtime.bigint();
      const localDigest = extractRepoDigest(imageInfo, image);
      const manifestInfo = localDigest
        ? await getGhcrManifestInfoCached(image, pat).catch((e) => {
            console.warn(`[resolve] ${name}: manifest digest check failed: ${e.message}`);
            return null;
          })
        : null;
      if (manifestInfo?.digest && localDigest) {
        pullUpdateAvailable = manifestInfo.digest !== localDigest;
        // The tag moved, but it moved ONTO a pre-release: pulling would
        // land this container on a beta/rc. Don't offer that as an update.
        if (
          pullUpdateAvailable &&
          manifestInfo.version &&
          !allowsPrerelease(installedVersion) &&
          isPreRelease(manifestInfo.version)
        ) {
          console.log(
            `[resolve] ${name}: tag ${extractTag(image)} now resolves to pre-release ${manifestInfo.version}; update suppressed`
          );
          pullUpdateAvailable = false;
        }
        updateAvailable = updateAvailable || pullUpdateAvailable;
      }
      recordTiming(
        "check-ghcr-manifest-digest",
        elapsedMs(digestStart),
        `pullUpdate=${pullUpdateAvailable}`
      );

      // No version label, so the installed "version" is a timestamp and
      // latestVersion would just repeat it. Name the build the tag points
      // at: the release GHCR carries on the same digest, else its creation
      // time (only when that build is offered as an update).
      if (installedFromCreated && manifestInfo?.digest) {
        try {
          const release = await findGhcrReleaseTagForDigest(image, sourceUrl, pat, manifestInfo.digest);
          if (release) {
            latestVersion = release;
            if (manifestInfo.digest === localDigest) installedVersion = release;
          } else if (pullUpdateAvailable) {
            const { repo, name: imgName } = parseGhcrImage(image);
            const { value } = await getGhcrLatestCreatedCached(image, repo, imgName, pat);
            if (value) latestVersion = value;
          }
        } catch (e) {
          console.warn(`[resolve] ${name}: naming the latest build failed: ${e.message}`);
        }
        console.log(`[resolve] ${name}: label-less build named installed=${installedVersion} latest=${latestVersion}`);
      }
    } else if (!hasDigest(image)) {
      // Docker Hub: tag-based comparison. Also entered for
      // timestamp-fallback images (":latest" with no usable version
      // label) — Docker Hub exposes per-tag digests, so we can still
      // decide update-availability by digest even when the installed
      // "version" is a creation timestamp.
      const registryTagsStart = process.hrtime.bigint();
      // Fetch tags once and use the same list for both the
      // installed-version refinement and the latest-version lookup — they
      // share a cache so this is one network call.
      const tags = await getRegistryTags(image);
      recordTiming("fetch-registry-tags", elapsedMs(registryTagsStart));

      const compareStart = process.hrtime.bigint();
      // Refine `installedVersion` if the registry tells us a more specific
      // tag points to our local image. Catches cases like Dashy where the
      // OCI label is "4.0" but the tag pointing to that exact digest is
      // "4.0.6".
      const localDigest = extractRepoDigest(imageInfo, image);
      const refined = findCurrentVersionByDigest(tags, localDigest);
      if (refined && refined !== installedVersion) {
        console.log(`[resolve] ${name}: refined ${installedVersion} → ${refined} via digest match`);
        installedVersion = refined;
        installedFromCreated = false;
      }

      if (installedFromCreated) {
        // Installed version is a creation timestamp — tag names can't be
        // compared against it, so compare digests of the pulled tag instead.
        const pulledTag = extractTag(image);
        const remoteDigest = tags.find((t) => t.name === pulledTag)?.digest || null;
        console.log(
          `[resolve] ${name}: digest compare tag=${pulledTag} local=${localDigest?.slice(7, 19) ?? "none"} remote=${remoteDigest?.slice(7, 19) ?? "none"}`
        );

        if (remoteDigest && localDigest && remoteDigest === localDigest) {
          // The tag still points at exactly what we're running.
          latestVersion = installedVersion;
          updateAvailable = false;
        } else {
          // Prefer the version tag sharing the remote tag's digest; fall
          // back to the highest version-shaped tag (some repos rebuild
          // "latest" without moving the version tags, so digests differ).
          const allowPre = allowsPrerelease(installedVersion);
          let mapped = remoteDigest
            ? findCurrentVersionByDigest(tags, remoteDigest)
            : null;
          // The tag we'd pull now resolves to a pre-release — report the
          // newest stable instead, and don't advertise the pull.
          const pulledIsPre = Boolean(mapped) && !allowPre && isPreRelease(mapped);
          if (pulledIsPre) {
            console.log(
              `[resolve] ${name}: tag ${pulledTag} now resolves to pre-release ${mapped}; update suppressed`
            );
            mapped = null;
          }
          const latest = mapped || findLatestVersionTag(tags, installedVersion, allowPre);
          if (latest) latestVersion = latest;
          updateAvailable =
            !pulledIsPre &&
            Boolean(remoteDigest && localDigest && remoteDigest !== localDigest);
        }
        // Here the comparison IS the same-tag pull check.
        pullUpdateAvailable = updateAvailable;
      } else {
        const allowPre = allowsPrerelease(installedVersion);
        const latest = findLatestVersionTag(tags, installedVersion, allowPre);
        console.log(`[resolve] ${name}: pattern=${guessTagPattern(installedVersion)}, latestFound=${latest}`);

        if (latest) {
          latestVersion = latest;
          updateAvailable = normalizeTag(latest) !== normalizeTag(installedVersion);
        }

        // Same-tag pull check via the digest Docker Hub exposes per tag
        // (a container pinned to e.g. "postgres:14" may have no newer
        // "14" build even though newer majors exist — and vice versa).
        const remoteDigest = tags.find((t) => t.name === extractTag(image))?.digest || null;
        if (remoteDigest && localDigest) {
          pullUpdateAvailable = remoteDigest !== localDigest;
          // Pulling would move this container onto a pre-release build of
          // its own tag (e.g. ":latest" republished as an rc) — suppress.
          const pulledVersion = pullUpdateAvailable
            ? findCurrentVersionByDigest(tags, remoteDigest)
            : null;
          if (pulledVersion && !allowPre && isPreRelease(pulledVersion)) {
            console.log(
              `[resolve] ${name}: tag ${extractTag(image)} now resolves to pre-release ${pulledVersion}; update suppressed`
            );
            pullUpdateAvailable = false;
          }
          updateAvailable = updateAvailable || pullUpdateAvailable;
        }
      }
      recordTiming("compare-versions", elapsedMs(compareStart));
    }
  } catch (e) {
    console.error(`[version-check] ${image}: ${e.message}`);
    error = e.message;
  }

  const stats = await statsPending;

  const totalMs = elapsedMs(containerStart);
  recordTiming(
    "total",
    totalMs,
    `updateAvailable=${updateAvailable}${error ? " hasError=true" : ""}`
  );

  // Compose project (stack) this container belongs to, used by the
  // dashboard to group services of one stack into a single row.
  const project = c.Labels?.["com.docker.compose.project"] || null;

  return {
    name,
    status: c.State,
    // Human status line ("Up 3 hours (healthy)", "Exited (1) 2 hours ago")
    // — the dashboard derives health / exit-code coloring from it.
    ...(c.Status && { statusText: c.Status }),
    // CPU / memory snapshot; absent for non-running containers.
    ...(stats && { stats }),
    image,
    ...(project && { project }),
    ...(sourceUrl && { sourceUrl }),
    currentVersion: installedVersion,
    latestVersion,
    updateAvailable,
    // Unknown (null) degrades to updateAvailable so the button still
    // shows where we couldn't compare digests.
    pullUpdateAvailable: pullUpdateAvailable ?? updateAvailable,
    canUpdate: updatable,
    ...(error && { versionCheckError: error }),
  };
}

/* ------------------------------------------------------------------ */
/*  Fetch containers from a remote server                             */
/* ------------------------------------------------------------------ */

function fetchRemoteContainers(server) {
  return new Promise((resolve, reject) => {
    const url = new URL("/containers", server.url);
    const proto = url.protocol === "https:" ? https : http;

    const req = proto.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "GET",
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            const json = JSON.parse(data);
            resolve(
              (json.containers || []).map((c) => ({ ...c, server: server.label }))
            );
          } catch (e) {
            reject(new Error(`Parse error from ${server.label}: ${e.message}`));
          }
        });
      }
    );

    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error(`Timeout connecting to ${server.label} (${server.url})`));
    });
    req.on("error", reject);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/*  /containers — local only                                          */
/* ------------------------------------------------------------------ */

app.get("/containers", async (req, res) => {
  const requestId = Math.random().toString(36).slice(2, 8);
  const requestStart = process.hrtime.bigint();
  const perContainerTiming = new Map();

  const onContainerTiming = ({ name, stage, ms }) => {
    const current = perContainerTiming.get(name) || { totalMs: 0, stages: [] };
    if (stage === "total") {
      current.totalMs = ms;
    } else {
      current.stages.push({ stage, ms });
    }
    perContainerTiming.set(name, current);
  };

  try {
    const listStart = process.hrtime.bigint();
    // all=true: stopped/crashed containers stay visible (with a status
    // dot) instead of silently disappearing from the dashboard.
    const raw = await dockerRequest("/containers/json?all=true");
    logTiming(
      `[/containers:${requestId}]`,
      "docker-list",
      elapsedMs(listStart),
      `count=${raw.length}`
    );

    const filterStart = process.hrtime.bigint();
    const filtered = raw.filter((c) => {
      const name = c.Names[0].replace(/^\//, "");
      return !isExcluded(c.Image, name);
    });
    logTiming(
      `[/containers:${requestId}]`,
      "filter",
      elapsedMs(filterStart),
      `count=${filtered.length}`
    );

    const resolveStart = process.hrtime.bigint();
    const containers = await Promise.all(
      filtered.map((c) => resolveContainer(c, onContainerTiming))
    );
    logTiming(
      `[/containers:${requestId}]`,
      "resolve-all",
      elapsedMs(resolveStart),
      `count=${containers.length}`
    );

    const slowestContainers = [...perContainerTiming.entries()]
      .map(([name, data]) => ({
        name,
        totalMs: data.totalMs || data.stages.reduce((sum, stage) => sum + stage.ms, 0),
        topStages: [...data.stages].sort((a, b) => b.ms - a.ms).slice(0, 3),
      }))
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, 5);

    for (const item of slowestContainers) {
      const topStagesText = item.topStages
        .map((stage) => `${stage.stage}=${stage.ms.toFixed(1)}ms`)
        .join(", ");
      logTiming(
        `[/containers:${requestId}]`,
        `slow-container ${item.name}`,
        item.totalMs,
        topStagesText ? `top=${topStagesText}` : ""
      );
    }

    logTiming(
      `[/containers:${requestId}]`,
      "request-total",
      elapsedMs(requestStart),
      `returned=${containers.length}`
    );

    res.json({ containers });
  } catch (err) {
    logTiming(`[/containers:${requestId}]`, "request-total", elapsedMs(requestStart), "status=500");
    console.error(`[/containers:${requestId}]`, err);
    res.status(500).json({ error: err.message });
  }
});

/* ------------------------------------------------------------------ */
/*  /all-containers — local + all remote servers merged               */
/* ------------------------------------------------------------------ */

app.get("/all-containers", async (req, res) => {
  async function fetchLocal() {
    const raw = await dockerRequest("/containers/json?all=true");
    const filtered = raw.filter((c) => {
      const name = c.Names[0].replace(/^\//, "");
      return !isExcluded(c.Image, name);
    });
    const containers = await Promise.all(filtered.map(resolveContainer));
    return containers.map((c) => ({ ...c, server: LOCAL_LABEL }));
  }

  const tasks = [fetchLocal(), ...REMOTE_SERVERS.map(fetchRemoteContainers)];
  const settled = await Promise.allSettled(tasks);

  const servers = [];

  for (let i = 0; i < settled.length; i++) {
    const label = i === 0 ? LOCAL_LABEL : REMOTE_SERVERS[i - 1].label;
    if (settled[i].status === "fulfilled") {
      servers.push({ label, ok: true, containers: settled[i].value });
    } else {
      console.error(`[all-containers] ${label}: ${settled[i].reason.message}`);
      servers.push({ label, ok: false, error: settled[i].reason.message, containers: [] });
    }
  }

  const allContainers = servers.flatMap((s) => s.containers);
  const summary = servers.map(({ label, ok, error, containers }) => ({
    label,
    ok,
    ...(error && { error }),
    total: containers.length,
    updatesAvailable: containers.filter((c) => c.updateAvailable).length,
  }));

  res.json({ servers: summary, containers: allContainers });
});

/* ------------------------------------------------------------------ */
/*  Update helpers: docker compose, or a cleaned container copy       */
/* ------------------------------------------------------------------ */

const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;

// This server's own container, from the /etc/hostname bind mount Docker
// sets up (…/containers/<id>/hostname). Updating it would stop this
// process halfway through the update.
const SELF_CONTAINER_ID = (() => {
  try {
    return readFileSync("/proc/self/mountinfo", "utf8")
      .match(/\/containers\/([0-9a-f]{64})\//)?.[1] ?? null;
  } catch {
    return null;
  }
})();

function badRequest(message) {
  return Object.assign(new Error(message), { httpStatus: 400 });
}

// Only PATH/HOME/DOCKER_* are passed on: compose interpolates ${VAR} from
// the process env ahead of a project's .env, so this server's own settings
// and tokens must not leak into other projects.
const COMPOSE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => k === "PATH" || k === "HOME" || k.startsWith("DOCKER_")
  )
);

function runCompose(projectArgs, command) {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      ["compose", ...projectArgs, ...command],
      { env: COMPOSE_ENV, timeout: UPDATE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const detail = stderr.trim().split("\n").slice(-5).join("\n") || err.message;
        reject(new Error(`docker compose ${command[0]} failed: ${detail}`));
      }
    );
  });
}

let composeCliPromise = null;

function composeCliAvailable() {
  composeCliPromise ??= runCompose([], ["version"]).then(
    () => true,
    (e) => {
      console.warn(`[update] ${e.message}`);
      return false;
    }
  );
  return composeCliPromise;
}

// The compose arguments for a container's project, with paths as this
// container sees them, or { reason } when compose can't be used for it.
async function resolveComposeTarget(labels = {}) {
  const project = labels["com.docker.compose.project"];
  const workingDir = labels["com.docker.compose.project.working_dir"];
  const configFiles = labels["com.docker.compose.project.config_files"];
  if (!project || !workingDir || !configFiles) {
    return { reason: "not created by docker compose" };
  }
  if (labels["com.docker.compose.oneoff"] === "True") {
    return { reason: "one-off `docker compose run` container" };
  }

  // A compose-dir override relocates the project tree; re-base the files
  // compose recorded under the host-native working dir onto it.
  const dir = extractComposeDir(labels);
  const rebase = (p) =>
    dir !== workingDir && p.startsWith(workingDir)
      ? dir + p.slice(workingDir.length).replace(/\\/g, "/")
      : p;
  const files = configFiles.split(",").map(rebase);
  const envFiles = (labels["com.docker.compose.project.environment_file"] || "")
    .split(",")
    .filter(Boolean)
    .map(rebase);

  for (const f of [...files, ...envFiles]) {
    try {
      accessSync(f, fsConstants.R_OK);
    } catch {
      return { reason: `${f} is not readable from this container` };
    }
  }
  if (!(await composeCliAvailable())) {
    return { reason: "docker compose CLI is not installed in this container" };
  }

  return {
    project,
    args: [
      "-p", project,
      "--project-directory", dir,
      ...files.flatMap((f) => ["-f", f]),
      ...envFiles.flatMap((f) => ["--env-file", f]),
    ],
  };
}

// Brings a project in line with its compose file: pull, then `up -d`, so
// compose recreates whatever drifted from the file (image, env, ports, ...).
async function composeUpdate({ project, args }, force) {
  const filter = encodeURIComponent(
    JSON.stringify({ label: [`com.docker.compose.project=${project}`] })
  );
  const listProject = () => dockerRequest(`/containers/json?all=true&filters=${filter}`);

  const before = await listProject();
  if (SELF_CONTAINER_ID && before.some((c) => c.Id === SELF_CONTAINER_ID)) {
    throw badRequest(`Project ${project} contains docker-status-api itself; update it on the host instead`);
  }

  // Only the running services: a project-wide `up` would also start the
  // ones deliberately left stopped.
  const services = [...new Set(
    before
      .filter((c) => c.State === "running" && c.Labels["com.docker.compose.oneoff"] !== "True")
      .map((c) => c.Labels["com.docker.compose.service"])
  )];

  // Pull through the engine API, which carries the GHCR_TOKENS auth the
  // CLI lacks; `up` then finds the images present. Digest-pinned and
  // locally built images have nothing to pull.
  const config = JSON.parse(
    await runCompose(args, ["config", "--format", "json", ...services])
  );
  const images = [...new Set(
    Object.values(config.services ?? {})
      .filter((s) =>
        s.image &&
        !s.build &&
        !s.image.includes("@sha256:") &&
        !["never", "build"].includes(s.pull_policy)
      )
      .map((s) => s.image)
  )];
  for (const image of images) {
    console.log(`[update] ${project}: pulling ${image}`);
    await dockerPullImage(image, makeRegistryAuth(image, getGhcrToken(image)));
    clearCachedTags(image);
  }

  console.log(`[update] ${project}: docker compose up -d ${services.join(" ")}`);
  await runCompose(args, ["up", "-d", ...(force ? ["--force-recreate"] : []), ...services]);

  const beforeIds = new Set(before.map((c) => c.Id));
  const recreatedContainers = (await listProject())
    .filter((c) => !beforeIds.has(c.Id))
    .map((c) => c.Names[0].replace(/^\//, ""));
  return { project, services, recreatedContainers };
}

// One compose run per project at a time; concurrent callers share it.
const composeUpdatesInFlight = new Map();

function composeUpdateOnce(target, force) {
  if (!composeUpdatesInFlight.has(target.project)) {
    composeUpdatesInFlight.set(
      target.project,
      composeUpdate(target, force).finally(() => composeUpdatesInFlight.delete(target.project))
    );
  }
  return composeUpdatesInFlight.get(target.project);
}

// Docker bakes the image's defaults (env, labels, cmd, healthcheck, ...)
// into a container's Config at create time. Copied onto a newer image they
// would pin the OLD image's defaults, so whatever still matches the old
// image is dropped and the new one supplies its own (Watchtower's rules).
function stripImageDefaults(config, imageConfig, portBindings) {
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const without = (obj, defaults) =>
    Object.fromEntries(Object.entries(obj ?? {}).filter(([k]) => !(k in (defaults ?? {}))));
  const imageEnv = new Set(imageConfig.Env ?? []);

  const out = {
    ...config,
    Env: (config.Env ?? []).filter((e) => !imageEnv.has(e)),
    Labels: Object.fromEntries(
      Object.entries(config.Labels ?? {}).filter(([k, v]) => imageConfig.Labels?.[k] !== v)
    ),
    Volumes: without(config.Volumes, imageConfig.Volumes),
    // Published ports stay exposed whatever the new image declares.
    ExposedPorts: {
      ...without(config.ExposedPorts, imageConfig.ExposedPorts),
      ...Object.fromEntries(Object.keys(portBindings ?? {}).map((p) => [p, {}])),
    },
  };
  if (same(config.Entrypoint, imageConfig.Entrypoint)) {
    out.Entrypoint = null;
    if (same(config.Cmd, imageConfig.Cmd)) out.Cmd = null;
  }
  for (const k of ["WorkingDir", "User", "StopSignal"]) {
    if (config[k] === imageConfig[k]) delete out[k];
  }
  if (config.Healthcheck && imageConfig.Healthcheck) {
    const own = Object.fromEntries(
      Object.entries(config.Healthcheck).filter(([k, v]) => !same(v, imageConfig.Healthcheck[k]))
    );
    out.Healthcheck = Object.keys(own).length ? own : null;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  /update/:name — pull + recreate a container (or its compose stack) */
/* ------------------------------------------------------------------ */

app.post("/update/:name", async (req, res) => {
  const { name } = req.params;
  const { server } = req.query; // ?server=nas or ?server=windows

  // If targeted at a remote server — proxy the request
  if (server && server !== LOCAL_LABEL) {
    const remote = REMOTE_SERVERS.find((s) => s.label === server);
    if (!remote) {
      return res.status(404).json({ error: `Unknown server: ${server}` });
    }
    try {
      console.log(`[update] Proxying update of ${name} to ${remote.label} (${remote.url})`);
      const { status, body } = await httpPost(
        `${remote.url}/update/${encodeURIComponent(name)}`,
        UPDATE_TIMEOUT_MS
      );
      return res.status(status).json(body);
    } catch (e) {
      return res.status(502).json({ error: `Failed to proxy update to ${remote.label}: ${e.message}` });
    }
  }

  // Local update. A compose container whose project files are readable
  // here goes through `docker compose`, so compose-file edits (env, ports,
  // tags, ...) land too. Anything else is Watchtower-style: pull the image,
  // then recreate the container from its own Config + HostConfig + network
  // attachments, minus the old image's defaults.
  const force = req.query.force === "1" || req.query.force === "true";

  try {
    const containers = await dockerRequest("/containers/json");
    const c = containers.find((c) =>
      c.Names.some((n) => n.replace(/^\//, "") === name)
    );
    if (!c) return res.status(404).json({ error: `Container not found: ${name}` });

    const target = await resolveComposeTarget(c.Labels);
    if (!target.reason) {
      const result = await composeUpdateOnce(target, force);
      const recreated = result.recreatedContainers.length > 0;
      console.log(
        `[update] ${name}: compose project ${result.project} — ` +
          (recreated ? `recreated ${result.recreatedContainers.join(", ")}` : "nothing recreated")
      );
      return res.json({
        ok: true,
        name,
        method: "compose",
        recreated,
        ...result,
        ...(!recreated && { message: "Project already matches its compose file and images." }),
      });
    }
    // Reported back so the dashboard can say the compose file wasn't used.
    const composeSkipped = c.Labels?.["com.docker.compose.project"] ? target.reason : null;
    if (composeSkipped) console.log(`[update] ${name}: compose not used — ${composeSkipped}`);

    if (c.Id === SELF_CONTAINER_ID) {
      throw badRequest(`${name} is docker-status-api itself; update it on the host instead`);
    }

    // Inspect the current container so we have its full config to recreate
    // with — env vars, ports, mounts, restart policy, networks, labels, etc.
    const inspect = await dockerRequest(`/containers/${c.Id}/json`);
    const image = inspect.Config.Image;

    if (image.startsWith("sha256:") || image.includes("@sha256:")) {
      return res.status(400).json({
        error: `Container ${name} pins an image by digest (${image}); ` +
          `there's no newer version to pull. Re-create it with a tag instead.`,
      });
    }

    // 1) Pull the image. For private GHCR repos we authenticate with the
    //    same PAT used elsewhere in this server.
    const pat = getGhcrToken(image);
    const auth = makeRegistryAuth(image, pat);
    console.log(`[update] ${name}: pulling ${image}${auth ? " (with auth)" : ""}`);
    await dockerPullImage(image, auth);

    // 2) Resolve the freshly-pulled tag to its image ID. If it matches the
    //    one the running container is using, there's nothing to do.
    const newImage = await dockerRequest(`/images/${encodeURIComponent(image)}/json`);
    const newImageId = newImage?.Id;
    const oldImageId = inspect.Image;

    if (newImageId && newImageId === oldImageId && !force) {
      console.log(`[update] ${name}: already on ${newImageId.slice(7, 19)}, no recreate`);
      clearCachedTags(image);
      return res.json({
        ok: true,
        name,
        method: "copy",
        recreated: false,
        imageId: newImageId,
        message: "Image already up to date — container left as-is.",
      });
    }

    // Read before the old container goes, so the image is still in use.
    const oldImage = await dockerRequest(`/images/${oldImageId}/json`);

    // 3) Stop the old container (skip if it's not running anyway), then
    //    remove it. We free the name so the new container can claim it.
    if (inspect.State?.Running) {
      console.log(`[update] ${name}: stopping ${c.Id.slice(0, 12)}`);
      await dockerApi("POST", `/containers/${c.Id}/stop?t=10`);
    }
    console.log(`[update] ${name}: removing ${c.Id.slice(0, 12)}`);
    await dockerApi("DELETE", `/containers/${c.Id}?v=false`);

    // 4) Build the create body from the inspect data. Docker only allows
    //    one network in NetworkingConfig.EndpointsConfig at create time,
    //    so we pick the first and connect to any others after creation.
    const networks = inspect.NetworkSettings?.Networks ?? {};
    const networkNames = Object.keys(networks);
    const firstNetwork = networkNames[0];

    const createBody = {
      ...stripImageDefaults(
        inspect.Config,
        oldImage?.Config ?? {},
        inspect.HostConfig?.PortBindings
      ),
      HostConfig: inspect.HostConfig,
    };
    if (firstNetwork) {
      createBody.NetworkingConfig = {
        EndpointsConfig: { [firstNetwork]: networks[firstNetwork] },
      };
    }

    console.log(`[update] ${name}: creating new container`);
    const created = await dockerApi(
      "POST",
      `/containers/create?name=${encodeURIComponent(name)}`,
      createBody
    );
    const newId = created.Id;

    // 5) Connect remaining networks (compose stacks rarely have more than
    //    one, but we handle it for completeness).
    for (let i = 1; i < networkNames.length; i++) {
      const netName = networkNames[i];
      console.log(`[update] ${name}: connecting to network ${netName}`);
      await dockerApi(
        "POST",
        `/networks/${encodeURIComponent(netName)}/connect`,
        { Container: newId, EndpointConfig: networks[netName] }
      );
    }

    // 6) Start it.
    console.log(`[update] ${name}: starting ${newId.slice(0, 12)}`);
    await dockerApi("POST", `/containers/${newId}/start`);

    clearCachedTags(image);

    return res.json({
      ok: true,
      name,
      method: "copy",
      recreated: true,
      oldImageId,
      newImageId,
      newContainerId: newId,
      ...(composeSkipped && { composeSkipped }),
    });
  } catch (e) {
    console.error(`[update] ${name}: ${e.message}`);
    return res.status(e.httpStatus || 500).json({ error: e.message });
  }
});

/* ------------------------------------------------------------------ */
/*  /logs/:name — recent container logs (local or proxied to remote)  */
/* ------------------------------------------------------------------ */

app.get("/logs/:name", async (req, res) => {
  const { name } = req.params;
  const { server } = req.query;
  // Bounded: 1 hour to 7 days, default 24h. tail caps the volume for
  // chatty containers regardless of the window.
  const hours = Math.min(parsePositiveInt(req.query.hours, 24), 24 * 7);
  const TAIL_LINES = 1000;

  if (server && server !== LOCAL_LABEL) {
    const remote = REMOTE_SERVERS.find((s) => s.label === server);
    if (!remote) {
      return res.status(404).json({ error: `Unknown server: ${server}` });
    }
    try {
      const { status, body } = await httpGetJson(
        `${remote.url}/logs/${encodeURIComponent(name)}?hours=${hours}`
      );
      return res.status(status).json(body);
    } catch (e) {
      return res.status(502).json({
        error: `Failed to proxy logs from ${remote.label}: ${e.message}`,
      });
    }
  }

  try {
    // all=true so logs of stopped/crashed containers stay reachable —
    // that's exactly when they're most interesting.
    const containers = await dockerRequest("/containers/json?all=true");
    const c = containers.find((c) =>
      c.Names.some((n) => n.replace(/^\//, "") === name)
    );
    if (!c) return res.status(404).json({ error: `Container not found: ${name}` });

    const since = Math.floor(Date.now() / 1000) - hours * 3600;
    const { status, body } = await dockerRequestRaw(
      `/containers/${c.Id}/logs?stdout=true&stderr=true&timestamps=true` +
        `&since=${since}&tail=${TAIL_LINES}`
    );
    if (status !== 200) {
      return res.status(502).json({ error: `Docker logs request → HTTP ${status}` });
    }

    // Trim RFC3339 nanosecond timestamps down to seconds for readability.
    const logs = demuxDockerLogStream(body).replace(
      /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d+Z?\s?/gm,
      "$1 "
    );

    res.json({ name, hours, tail: TAIL_LINES, logs });
  } catch (err) {
    console.error(`[logs] ${name}: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

/* ------------------------------------------------------------------ */
/*  /start | /stop | /restart /:name — container lifecycle control    */
/* ------------------------------------------------------------------ */

// The three lifecycle endpoints are identical apart from the Docker engine
// path they hit, so they're built from one factory. They mirror the
// remote-proxy pattern used by /update and /logs, and reuse dockerApi()
// (the same helper /update already uses to stop/start during a recreate).
function makeLifecycleHandler(verb, dockerPath) {
  return async (req, res) => {
    const { name } = req.params;
    const { server } = req.query;

    // Remote target → proxy. We call the remote WITHOUT a server param so it
    // treats the request as local, exactly like the /update proxy does.
    if (server && server !== LOCAL_LABEL) {
      const remote = REMOTE_SERVERS.find((s) => s.label === server);
      if (!remote) {
        return res.status(404).json({ error: `Unknown server: ${server}` });
      }
      try {
        const { status, body } = await httpPost(
          `${remote.url}/${verb}/${encodeURIComponent(name)}`
        );
        return res.status(status).json(body);
      } catch (e) {
        return res.status(502).json({
          error: `Failed to proxy ${verb} to ${remote.label}: ${e.message}`,
        });
      }
    }

    try {
      // all=true so a stopped container is still findable (needed for /start).
      const containers = await dockerRequest("/containers/json?all=true");
      const c = containers.find((c) =>
        c.Names.some((n) => n.replace(/^\//, "") === name)
      );
      if (!c) return res.status(404).json({ error: `Container not found: ${name}` });

      try {
        await dockerApi("POST", `/containers/${c.Id}${dockerPath}`);
        return res.json({ ok: true, name, action: verb });
      } catch (e) {
        // 304 = already started (start) / already stopped (stop): benign no-op.
        if (e.statusCode === 304) {
          return res.json({ ok: true, name, action: verb, noop: true });
        }
        throw e;
      }
    } catch (err) {
      console.error(`[${verb}] ${name}: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  };
}

app.post("/start/:name", makeLifecycleHandler("start", "/start"));
app.post("/stop/:name", makeLifecycleHandler("stop", "/stop?t=10"));
app.post("/restart/:name", makeLifecycleHandler("restart", "/restart?t=10"));

/* ------------------------------------------------------------------ */
/*  /logs-view/:name — standalone log window (opened via window.open) */
/* ------------------------------------------------------------------ */

// Browser-side ANSI → HTML converter, injected into the log window.
//
// Many containers colourise their output with ANSI escape sequences
// (Emby, anything built on NestJS/chalk, ...). A terminal turns
// "ESC[32m" into green; a browser renders nothing for the ESC byte and
// leaves the "[32m" behind as visible noise. So we parse SGR colour
// codes into styled spans and drop every other escape sequence.
//
// Written with String.raw: this text is injected verbatim into a page
// built from a template literal, and String.raw keeps the regex
// backslashes single instead of forcing every "\x1b" to be written as
// "\\x1b". Do not use ${...} or backticks in here.
const ANSI_TO_HTML_JS = String.raw`
    // ANSI palette tuned for this window's dark background. Note colour 30
    // ("black"): apps such as Emby use it for punctuation, and rendering it
    // as actual black would be invisible here, so it maps to a mid grey.
    var ANSI = {
      30: '#6b7280', 31: '#ef5350', 32: '#4caf50', 33: '#ffb300',
      34: '#61afef', 35: '#c678dd', 36: '#56b6c2', 37: '#c4cbd8',
      90: '#8a97ab', 91: '#ff8a80', 92: '#7fd684', 93: '#ffd54f',
      94: '#82c4ff', 95: '#dda0ec', 96: '#7fd8e3', 97: '#ffffff'
    };

    function ansiClamp(x) { return Math.max(0, Math.min(255, x | 0)); }
    function ansiRgb(r, g, b) {
      return 'rgb(' + ansiClamp(r) + ',' + ansiClamp(g) + ',' + ansiClamp(b) + ')';
    }

    // xterm-256: 0-15 standard, 16-231 a 6x6x6 cube, 232-255 greyscale.
    function ansi256(n) {
      n = n | 0;
      if (n < 16) return ANSI[n < 8 ? 30 + n : 82 + n];
      if (n < 232) {
        var c = n - 16, L = [0, 95, 135, 175, 215, 255];
        return ansiRgb(L[Math.floor(c / 36) % 6], L[Math.floor(c / 6) % 6], L[c % 6]);
      }
      var v = 8 + (Math.min(n, 255) - 232) * 10;
      return ansiRgb(v, v, v);
    }

    var HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    function escHtml(s) {
      return s.replace(/[&<>"']/g, function (ch) { return HTML_ESC[ch]; });
    }

    function ansiState() {
      return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, reverse: false };
    }

    // Apply one SGR sequence's parameters to the running style state.
    function applySgr(st, params) {
      var codes = params === '' ? [0] : params.split(';').map(function (p) {
        var n = parseInt(p, 10);
        return isNaN(n) ? 0 : n;
      });
      for (var i = 0; i < codes.length; i++) {
        var n = codes[i];
        if (n === 0) { var fresh = ansiState(); for (var k in fresh) st[k] = fresh[k]; }
        else if (n === 1) st.bold = true;
        else if (n === 2) st.dim = true;
        else if (n === 3) st.italic = true;
        else if (n === 4) st.underline = true;
        else if (n === 7) st.reverse = true;
        else if (n === 22) { st.bold = false; st.dim = false; }
        else if (n === 23) st.italic = false;
        else if (n === 24) st.underline = false;
        else if (n === 27) st.reverse = false;
        else if (n === 39) st.fg = null;
        else if (n === 49) st.bg = null;
        else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) st.fg = ANSI[n];
        else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) st.bg = ANSI[n - 10];
        else if (n === 38 || n === 48) {
          // Extended colour: 5;<n> = 256-colour, 2;<r>;<g>;<b> = truecolor.
          var key = n === 38 ? 'fg' : 'bg';
          if (codes[i + 1] === 5) { st[key] = ansi256(codes[i + 2]); i += 2; }
          else if (codes[i + 1] === 2) { st[key] = ansiRgb(codes[i + 2], codes[i + 3], codes[i + 4]); i += 4; }
        }
      }
    }

    function ansiStyle(st) {
      var fg = st.fg, bg = st.bg;
      if (st.reverse) { var t = fg; fg = bg || '#16191f'; bg = t || '#c4cbd8'; }
      var s = '';
      if (fg) s += 'color:' + fg + ';';
      if (bg) s += 'background:' + bg + ';';
      if (st.bold) s += 'font-weight:600;';
      if (st.dim) s += 'opacity:.65;';
      if (st.italic) s += 'font-style:italic;';
      if (st.underline) s += 'text-decoration:underline;';
      return s;
    }

    function ansiSpan(chunk, st) {
      if (!chunk) return '';
      var s = ansiStyle(st);
      return s ? '<span style="' + s + '">' + escHtml(chunk) + '</span>' : escHtml(chunk);
    }

    // SGR (captured, applied) | any other CSI | OSC | 2-byte + charset
    // escapes | stray BEL. Everything matched but not captured is discarded.
    // The OSC branch also accepts end-of-line as a terminator so an
    // unterminated title sequence doesn't leak its payload as text.
    var ANSI_RE = /\x1b\[([0-9;:]*)m|\x1b\[[0-9;:<=>?]*[ -\/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[@-Z\\-_]|\x1b[ -\/]+[0-~]|\x07/g;

    function ansiLineToHtml(line) {
      var st = ansiState(), out = '', last = 0, m;
      ANSI_RE.lastIndex = 0;
      while ((m = ANSI_RE.exec(line))) {
        out += ansiSpan(line.slice(last, m.index), st);
        last = ANSI_RE.lastIndex;
        if (m[1] !== undefined) applySgr(st, m[1]);
      }
      return out + ansiSpan(line.slice(last), st);
    }

    // Colour state is reset per line, so a logger that forgets its reset
    // can't bleed its colour across the rest of the window. Stray C0
    // control bytes are dropped too - excluding ESC (0x1b) and BEL (0x07),
    // which the escape grammar above consumes (BEL terminates OSC).
    function ansiToHtml(text) {
      return String(text)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '')
        .replace(/[\x00-\x06\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, '')
        .split('\n')
        .map(ansiLineToHtml)
        .join('\n');
    }
`;

// The dashboard is embedded as an iframe inside Dashy, so an in-page modal
// gets clipped to the iframe. Logs instead open in a real separate window
// pointed at this route. Being same-origin as /dashboard, the page can
// fetch the existing /logs endpoint itself (with a refresh + time window).
app.get("/logs-view/:name", (req, res) => {
  const name = req.params.name;
  const server = typeof req.query.server === "string" ? req.query.server : "";

  const htmlEsc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
    );
  // Inject as JS string literals; escape "<" so a "</script>" inside a value
  // can't break out of the inline script.
  const jsName = JSON.stringify(name).replace(/</g, "\\u003c");
  const jsServer = JSON.stringify(server).replace(/</g, "\\u003c");
  const titleText = htmlEsc(server ? `${name} @ ${server}` : name);

  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${titleText} — logs</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: sans-serif; background: #16191f; color: #cdd6e4; height: 100vh; display: flex; flex-direction: column; }
    header { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid #2a3342; flex: none; }
    header .title { font-size: 13px; color: #cdd6e4; margin-right: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    header select, header button {
      background: #222a36; color: #cdd6e4; border: 1px solid #37415280;
      border-radius: 4px; padding: 3px 10px; font-size: 12px; cursor: pointer;
    }
    header button:hover, header select:hover { border-color: #86a6de; color: #fff; }
    pre {
      flex: 1; margin: 0; padding: 10px 12px; overflow: auto;
      font-size: 11px; line-height: 1.5; color: #c4cbd8;
      white-space: pre-wrap; overflow-wrap: anywhere;
    }
  </style>
</head>
<body>
  <header>
    <span class="title">${titleText}</span>
    <select id="hours" title="Time window">
      <option value="1">1h</option>
      <option value="6">6h</option>
      <option value="24" selected>24h</option>
      <option value="168">7d</option>
    </select>
    <button id="refresh">Refresh</button>
  </header>
  <pre id="log">Loading...</pre>
  <script>
${ANSI_TO_HTML_JS}
    var NAME = ${jsName};
    var SERVER = ${jsServer};
    var pre = document.getElementById('log');
    var hoursSel = document.getElementById('hours');
    document.title = (SERVER ? NAME + ' @ ' + SERVER : NAME) + ' — logs';

    function load() {
      pre.textContent = 'Loading...';
      var url = '/logs/' + encodeURIComponent(NAME) +
        '?server=' + encodeURIComponent(SERVER) +
        '&hours=' + encodeURIComponent(hoursSel.value);
      fetch(url).then(function (r) {
        return r.json().then(function (data) {
          return { ok: r.ok, statusText: r.statusText, data: data };
        });
      }).then(function (res) {
        if (!res.ok) {
          pre.textContent = 'Error: ' + (res.data.error || res.statusText);
          return;
        }
        // ansiToHtml escapes the log text itself, so assigning innerHTML
        // here is safe for untrusted container output.
        if (res.data.logs) pre.innerHTML = ansiToHtml(res.data.logs);
        else pre.textContent = '(no log output in the selected window)';
        pre.scrollTop = pre.scrollHeight;
      }).catch(function (e) {
        pre.textContent = 'Error: ' + e.message;
      });
    }

    document.getElementById('refresh').addEventListener('click', load);
    hoursSel.addEventListener('change', load);
    load();
  </script>
</body>
</html>`);
});

/* ------------------------------------------------------------------ */
/*  /dashboard — inline HTML widget for Dashy iframe                  */
/* ------------------------------------------------------------------ */

app.get("/dashboard", (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: sans-serif; font-size: 13px; background: transparent; color: #e0e0e0; padding: 2px; }
    table { width: 100%; border-collapse: collapse; }
    th { text-align: left; padding: 6px 8px; color: #888; font-weight: normal; border-bottom: 1px solid #333; }
    td { padding: 6px 8px; border-bottom: 1px solid #222; vertical-align: middle; }
    tr:hover td { background: #ffffff08; }
    .container-title {
      color: inherit;
      cursor: pointer;
      user-select: none;
    }
    .container-title::before {
      content: '▸';
      display: inline-block;
      margin-right: 5px;
      color: #6b7a95;
      font-size: 10px;
    }
    .container-title:hover { color: #ffffff; }
    .container-title:hover::before { color: #86a6de; }
    .container-title.expanded::before { content: '▾'; }
    .server { color: #7a8fff; font-size: 11px; margin-top: 2px; }
    .members { color: #8a97ab; font-size: 11px; margin-top: 2px; }
    .metric { white-space: nowrap; }
    .metric.na { color: #6b7a95; }
    .metric.warn { color: #ff9800; }
    .write-warn { color: #ff9800; margin-left: 6px; cursor: help; }
    .member-row > td { font-size: 12px; padding-top: 4px; padding-bottom: 4px; }
    .member-name { padding-left: 14px; white-space: nowrap; }
    .status-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-right: 6px;
      vertical-align: middle;
      flex: none;
    }
    .members .status-dot { width: 6px; height: 6px; margin-right: 4px; }
    .st-green { background: #4caf50; }
    .st-yellow { background: #ffb300; }
    .st-red { background: #f44336; }
    .st-gray { background: #7a7a7a; }
    .detail-row { display: none; }
    .detail-row.open { display: table-row; }
    .detail-row > td { background: #0f1218; border-bottom: 1px solid #222; }
    .detail-panel {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 4px 2px;
    }
    .detail-panel .sep {
      width: 1px;
      align-self: stretch;
      background: #2a3342;
      margin: 2px 4px;
    }
    /* Cumulative usage since start, above the buttons of an expanded row. */
    .io-stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 6px 16px;
      padding: 4px 2px 6px;
      font-size: 12px;
      color: #b8c2d3;
    }
    .io-name { color: #8a97ab; margin-bottom: 1px; }
    .io-label { display: inline-block; min-width: 34px; color: #6b7a95; }
    .io-stats .dim { color: #6b7a95; }
    .io-stats .warn { color: #ff9800; }
    .btn-cmd {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: #222a36;
      color: #cdd6e4;
      border: 1px solid #37415280;
      border-radius: 4px;
      padding: 3px 10px;
      font-size: 12px;
      cursor: pointer;
      text-decoration: none;
      white-space: nowrap;
    }
    .btn-cmd:hover { border-color: #86a6de; color: #fff; }
    .btn-cmd:disabled { opacity: 0.4; cursor: not-allowed; border-color: #37415280; color: #cdd6e4; }
    .btn-start:not(:disabled) { border-color: #4caf5080; color: #7fd684; }
    .btn-start:not(:disabled):hover { border-color: #4caf50; color: #b6f0b9; }
    .btn-stop:not(:disabled) { border-color: #f4433680; color: #ef8a82; }
    .btn-stop:not(:disabled):hover { border-color: #f44336; color: #ffb0aa; }
    .ok { color: #4caf50; }
    .update-badge { color: #ff9800; font-weight: bold; }
    .btn-update {
      background: #ff9800;
      color: #000;
      border: none;
      border-radius: 4px;
      padding: 3px 10px;
      font-size: 12px;
      cursor: pointer;
      font-weight: bold;
    }
    .btn-update:disabled {
      background: #555;
      color: #888;
      cursor: not-allowed;
    }
    .spinner { display: inline-block; animation: spin 1s linear infinite; }
    @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    .toast {
      position: fixed; bottom: 12px; left: 50%; transform: translateX(-50%);
      background: #333; color: #fff; padding: 8px 16px; border-radius: 6px;
      font-size: 12px; opacity: 0; transition: opacity 0.3s;
      pointer-events: none;
    }
    .toast.show { opacity: 1; }
    .toast.error { background: #c62828; }

    .version {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      width: 200px;
      display: block;
    }

    @media (max-width: 700px) {
      body {
        padding: 2px;
        font-size: 12px;
      }

      thead {
        display: none;
      }

      table,
      tbody,
      tr,
      td {
        display: block;
        width: 100%;
      }

      tr {
        border: 1px solid #2a3342;
        border-radius: 8px;
        margin-bottom: 10px;
        overflow: hidden;
        background: #ffffff05;
      }

      tr:hover td {
        background: transparent;
      }

      td {
        border-bottom: 1px solid #1f2734;
        padding: 8px 10px;
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
      }

      td:last-child {
        border-bottom: none;
      }

      td[data-label]::before {
        content: attr(data-label);
        color: #8da0bf;
        font-size: 10px;
        font-weight: bold;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        flex: 0 0 78px;
        margin-top: 3px;
      }

      td[data-label="Container"] {
        display: block;
      }

      td[data-label="Container"]::before {
        display: block;
        margin: 0 0 4px 0;
      }

      .versions,
      .metrics {
        flex: 1;
        min-width: 0;
      }

      .metric {
        text-align: right;
        white-space: normal;
      }

      .version {
        width: auto;
        max-width: 100%;
        white-space: normal;
        overflow: visible;
        text-overflow: clip;
        text-align: right;
        overflow-wrap: anywhere;
      }

      .btn-update {
        padding: 4px 10px;
      }

      /* Detail row is its own block-level card in the mobile layout; pull it
         up so it reads as attached to the row it expands. */
      .detail-row.open { display: block; margin-top: -6px; }
      .member-name { padding-left: 0; }
      .detail-panel { align-items: stretch; }
      .detail-panel .sep { display: none; }
      .btn-cmd { justify-content: center; flex: 1 1 auto; }
    }
  </style>
</head>
<body>
  <table>
    <thead>
      <tr>
        <th>Container</th>
        <th>CPU / Mem</th>
        <th>Current</th>
        <th>Latest</th>
        <th>Update</th>
      </tr>
    </thead>
    <tbody id="tbody"><tr><td colspan="5" style="color:#555;padding:8px">Loading...</td></tr></tbody>
  </table>
  <div class="toast" id="toast"></div>

  <script>
    const API_BASE = '';

    function showToast(msg, isError = false) {
      const t = document.getElementById('toast');
      t.textContent = msg;
      t.className = 'toast show' + (isError ? ' error' : '');
      setTimeout(() => t.className = 'toast', 10000);
    }

    // Groups currently rendered; doUpdate() looks them up by index.
    let groups = [];

    function esc(s) {
      const d = document.createElement('div');
      d.textContent = s == null ? '' : String(s);
      // innerHTML leaves quotes alone; escape them too so the result is
      // safe inside attribute values (title="...") as well.
      return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // One row per compose project (per server); containers without a
    // project label stay individual rows.
    function groupContainers(containers) {
      const map = new Map();
      for (const c of containers) {
        const key = c.server + '|' + (c.project || 'solo:' + c.name);
        if (!map.has(key)) {
          map.set(key, { server: c.server, title: c.project || c.name, containers: [] });
        }
        map.get(key).containers.push(c);
      }
      for (const g of map.values()) {
        // A project with a single (non-excluded) container reads better
        // under its precise container name.
        if (g.containers.length === 1) g.title = g.containers[0].name;
      }
      return [...map.values()];
    }

    // Always a single line. A group whose members differ lists the distinct
    // values; the per-container breakdown lives in the expanded member rows.
    function versionCell(g, field) {
      const unique = [...new Set(g.containers.map(c => c[field]))];
      const title = g.containers.length > 1
        ? g.containers.map(c => c.name + ': ' + c[field]).join('\\n')
        : unique[0];
      return \`<div class='versions'><div class='version' title="\${esc(title)}">\${esc(unique.join(', '))}</div></div>\`;
    }

    // Memory at or above this share of a container's OWN limit is flagged:
    // that's where the kernel starts OOM-killing. Containers without a
    // limit are only bounded by host RAM, so they're never flagged.
    const MEM_WARN_RATIO = 0.9;

    // Binary units, matching what \`docker stats\` prints.
    function fmtBytes(b) {
      const MiB = 1024 * 1024, GiB = MiB * 1024, TiB = GiB * 1024;
      if (b >= TiB) return (b / TiB).toFixed(2) + ' TiB';
      if (b >= GiB) return (b / GiB).toFixed(2) + ' GiB';
      if (b >= MiB) return (b / MiB).toFixed(b >= 100 * MiB ? 0 : 1) + ' MiB';
      return Math.round(b / 1024) + ' KiB';
    }

    function fmtUsage(cpuPercent, memBytes) {
      const cpu = cpuPercent == null ? '–' : cpuPercent.toFixed(1) + '%';
      return cpu + ' · ' + fmtBytes(memBytes);
    }

    function memWarn(s) {
      return !!s.memLimitBytes && s.memUsedBytes >= s.memLimitBytes * MEM_WARN_RATIO;
    }

    function statsTitle(s) {
      const cpu = s.cpuPercent == null
        ? 'CPU: n/a'
        : \`CPU: \${s.cpuPercent.toFixed(1)}% (\${(s.cpuPercent / 100).toFixed(2)} of \${s.onlineCpus} cores)\`;
      const mem = s.memLimitBytes
        ? \`Memory: \${fmtBytes(s.memUsedBytes)} of \${fmtBytes(s.memLimitBytes)} limit (\${Math.round(s.memUsedBytes / s.memLimitBytes * 100)}%)\`
        : \`Memory: \${fmtBytes(s.memUsedBytes)} (no limit set)\`;
      return cpu + '\\n' + mem;
    }

    // CPU / memory snapshot taken when the page loaded. A group row shows
    // the stack total (Σ); the per-container figures live in the expanded
    // member rows.
    function resourceCell(g) {
      const running = g.containers.filter(c => c.stats);
      let line;
      if (!running.length) {
        line = \`<div class="metric na" title="Not running, or no stats reported">–</div>\`;
      } else if (g.containers.length === 1) {
        const s = running[0].stats;
        line = \`<div class="metric\${memWarn(s) ? ' warn' : ''}" title="\${esc(statsTitle(s))}">\${fmtUsage(s.cpuPercent, s.memUsedBytes)}</div>\`;
      } else {
        const cpus = running.map(c => c.stats.cpuPercent).filter(v => v != null);
        const totalCpu = cpus.length ? cpus.reduce((a, v) => a + v, 0) : null;
        const totalMem = running.reduce((a, c) => a + c.stats.memUsedBytes, 0);
        const anyWarn = running.some(c => memWarn(c.stats));
        line = \`<div class="metric\${anyWarn ? ' warn' : ''}" title="Total of \${running.length} running of \${g.containers.length} containers">Σ \${fmtUsage(totalCpu, totalMem)}</div>\`;
      }
      return \`<div class="metrics">\${line}</div>\`;
    }

    // A container writing more than this per day, on average since it
    // started, gets ⚠ next to its name and its write figure highlighted in
    // the expanded row: on an SSD that is wear worth knowing about.
    const DISK_WRITE_WARN_PER_DAY = 10 * 1024 * 1024 * 1024;

    function perDay(bytes, s) {
      return s.uptimeSeconds ? bytes / (s.uptimeSeconds / 86400) : null;
    }

    // Not judged in a container's first hour: start-up writes (migrations,
    // model downloads) extrapolated to a whole day would flag almost anything.
    const WRITE_WARN_MIN_UPTIME_S = 3600;

    // Average daily writes since start, when they reach the threshold.
    function heavyWrites(s) {
      if (!s || s.diskWriteBytes == null || !(s.uptimeSeconds >= WRITE_WARN_MIN_UPTIME_S)) return null;
      const day = perDay(s.diskWriteBytes, s);
      return day != null && day >= DISK_WRITE_WARN_PER_DAY ? day : null;
    }

    function fmtUptime(seconds) {
      const d = Math.floor(seconds / 86400);
      const h = Math.floor(seconds % 86400 / 3600);
      const m = Math.floor(seconds % 3600 / 60);
      return d ? \`\${d}d \${h}h\` : h ? \`\${h}h \${m}m\` : \`\${m}m\`;
    }

    // "2.56 TiB (49.2 GiB/day)": the total since start, plus the daily
    // average once the start time is known.
    function fmtTotal(bytes, s) {
      const day = perDay(bytes, s);
      return fmtBytes(bytes) + (day == null ? '' : \` <span class="dim">(\${fmtBytes(day)}/day)</span>\`);
    }

    // Disk, network and CPU of one running container since it started. Old
    // servers send none of these figures; their containers get no lines.
    function ioLines(s) {
      const lines = [];
      if (s.diskWriteBytes != null) {
        const warn = heavyWrites(s) != null;
        lines.push(\`<span class="io-label">Disk</span>read \${fmtTotal(s.diskReadBytes, s)} · <span\${warn ? ' class="warn"' : ''}>write \${fmtTotal(s.diskWriteBytes, s)}</span>\`);
      }
      if (s.netRxBytes != null) {
        lines.push(\`<span class="io-label">Net</span>in \${fmtTotal(s.netRxBytes, s)} · out \${fmtTotal(s.netTxBytes, s)}\`);
      }
      if (s.uptimeSeconds) {
        const now = s.cpuPercent == null ? 'n/a' : s.cpuPercent.toFixed(1) + '%';
        // Same convention as the CPU column: 100% = one full core.
        const avg = s.cpuSeconds == null ? 'n/a' : (s.cpuSeconds / s.uptimeSeconds * 100).toFixed(1) + '%';
        lines.push(\`<span class="io-label">CPU</span>now \${now} · average \${avg} <span class="dim">(up \${fmtUptime(s.uptimeSeconds)})</span>\`);
      }
      return lines;
    }

    // ⚠ after a row's name when any of its containers writes more than
    // DISK_WRITE_WARN_PER_DAY, so heavy writers show without expanding.
    // Text presentation (U+FE0E) so it takes the warning colour rather than
    // rendering as a platform emoji.
    function writeWarnMark(containers) {
      const lines = containers
        .map(c => ({ c, day: heavyWrites(c.stats) }))
        .filter(x => x.day != null)
        .map(({ c, day }) =>
          \`\${containers.length > 1 ? c.name + ': ' : ''}\${fmtBytes(day)}/day (\${fmtBytes(c.stats.diskWriteBytes)} in \${fmtUptime(c.stats.uptimeSeconds)})\`);
      if (!lines.length) return '';
      const title = \`Disk writes above \${fmtBytes(DISK_WRITE_WARN_PER_DAY)}/day on average since start:\\n\${lines.join('\\n')}\`;
      return \`<span class="write-warn" title="\${esc(title)}">&#x26A0;&#xFE0E;</span>\`;
    }

    // Per running container of the group, named when there is more than one.
    function ioPanel(g) {
      const blocks = g.containers
        .filter(c => c.stats)
        .map(c => {
          const lines = ioLines(c.stats);
          if (!lines.length) return '';
          const name = g.containers.length > 1 ? \`<div class="io-name">\${esc(c.name)}</div>\` : '';
          return \`<div class="io-block">\${name}\${lines.map(l => \`<div>\${l}</div>\`).join('')}</div>\`;
        })
        .filter(Boolean);
      return blocks.length
        ? \`<div class="io-stats" title="Totals since each container last started; per-day figures average over that time">\${blocks.join('')}</div>\`
        : '';
    }

    // Map a container's state (+ health / exit code when present) to a
    // dot color: green=running, yellow=starting/transitional,
    // red=faulted, gray=cleanly stopped.
    function statusColor(c) {
      const s = (c.status || '').toLowerCase();
      const text = (c.statusText || '').toLowerCase();
      if (s === 'running') {
        if (text.includes('unhealthy')) return 'red';
        if (text.includes('health: starting')) return 'yellow';
        return 'green';
      }
      if (s === 'restarting' || s === 'created') return 'yellow';
      if (s === 'dead') return 'red';
      if (s === 'exited') {
        const m = /exited \\((\\d+)\\)/.exec(text);
        const code = m ? parseInt(m[1], 10) : 0;
        // 130/137/143 = stopped via SIGINT/SIGKILL/SIGTERM (docker stop)
        return code === 0 || code === 130 || code === 137 || code === 143
          ? 'gray' : 'red';
      }
      return 'gray'; // paused, removing, unknown
    }

    const STATUS_SEVERITY = { green: 0, gray: 1, yellow: 2, red: 3 };

    function statusDot(color, title) {
      return \`<span class="status-dot st-\${color}" title="\${esc(title)}"></span>\`;
    }

    // Container names are [a-zA-Z0-9_.-], so embedding them in the inline
    // onclick handlers below is safe once HTML-escaped.

    // Clicking a row's title toggles the rows beneath it: one per member for
    // a compose group, then the action panel.
    function toggleDetail(idx, el) {
      const rows = document.querySelectorAll(\`.detail-row[data-group="\${idx}"]\`);
      if (!rows.length) return;
      const open = !rows[0].classList.contains('open');
      rows.forEach(r => r.classList.toggle('open', open));
      el.classList.toggle('expanded', open);
    }

    function logButton(c, withName) {
      return \`<button class="btn-cmd" onclick="openLogs('\${esc(c.name)}', '\${esc(c.server)}')">📄 Log\${withName ? ' ' + esc(c.name) : ''}</button>\`;
    }

    // Logs open in a real separate window — the dashboard is an iframe inside
    // Dashy, so an in-page panel would be clipped. One window per container,
    // reused/focused on repeat clicks via a stable window name.
    function openLogs(name, server) {
      const url = \`\${API_BASE}/logs-view/\${encodeURIComponent(name)}?server=\${encodeURIComponent(server)}\`;
      const winName = 'logs_' + (name + '_' + server).replace(/[^a-zA-Z0-9_]/g, '_');
      const w = window.open(url, winName, 'width=1000,height=720,scrollbars=yes,resizable=yes');
      if (w) w.focus();
      else showToast('Popup blocked — allow pop-ups for this dashboard', true);
    }

    // Whole-project lifecycle action. start → non-running members;
    // stop → running members; restart → all members. Sequential, because a
    // stack's members share networks/volumes and parallel changes get racy
    // (same reason doUpdate is sequential).
    async function groupAction(idx, action, btn) {
      const g = groups[idx];
      if (!g) return;
      const targets = action === 'start'
        ? g.containers.filter(c => c.status !== 'running')
        : action === 'stop'
          ? g.containers.filter(c => c.status === 'running')
          : g.containers.slice();
      if (!targets.length) return;

      const panel = btn.closest('.detail-panel');
      const buttons = panel ? [...panel.querySelectorAll('button')] : [btn];
      buttons.forEach(b => b.disabled = true);

      let failed = 0;
      for (let i = 0; i < targets.length; i++) {
        const c = targets[i];
        btn.innerHTML = targets.length > 1
          ? \`<span class="spinner">⟳</span> \${i + 1}/\${targets.length}\`
          : '<span class="spinner">⟳</span>';
        try {
          const res = await fetch(\`\${API_BASE}/\${action}/\${encodeURIComponent(c.name)}?server=\${encodeURIComponent(c.server)}\`, {
            method: 'POST',
          });
          const data = await res.json();
          if (!res.ok) {
            failed++;
            showToast(\`\${c.name}: \${data.error || res.statusText}\`, true);
          }
        } catch (e) {
          failed++;
          showToast(\`\${c.name}: \${e.message}\`, true);
        }
      }

      if (!failed) {
        const verb = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted';
        showToast(\`\${g.title} \${verb}\`);
      }
      // Let Docker settle, then refresh (rebuilds rows, collapsing the panel).
      setTimeout(loadContainers, 1500);
    }

    // Pulling only helps when the container's own tag has a newer build;
    // old remote servers may not send pullUpdateAvailable yet.
    function canPullUpdate(c) {
      return (c.pullUpdateAvailable !== undefined ? c.pullUpdateAvailable : c.updateAvailable) && c.canUpdate;
    }

    // The expanded panel: whole-project lifecycle controls, the official-site
    // link (moved here from the title), and — for a single container — its
    // log button. Group members get theirs on their own member rows.
    function detailPanel(g, idx) {
      const anyRunning = g.containers.some(c => c.status === 'running');
      const anyStopped = g.containers.some(c => c.status !== 'running');

      const cmd = (action, text, cls, enabled) =>
        \`<button class="btn-cmd \${cls}"\${enabled ? '' : ' disabled'} onclick="groupAction(\${idx}, '\${action}', this)">\${text}</button>\`;

      const controls = [
        cmd('start', '▶ Start', 'btn-start', anyStopped),
        cmd('stop', '■ Stop', 'btn-stop', anyRunning),
        cmd('restart', '⟳ Restart', 'btn-restart', g.containers.length > 0),
      ].join('');

      const sourceUrl = (g.containers.find(c => c.sourceUrl) || {}).sourceUrl;
      const linkBtn = sourceUrl
        ? \`<span class="sep"></span><a class="btn-cmd" href="\${esc(sourceUrl)}" target="_blank" rel="noopener">🔗 Open site</a>\`
        : '';

      const logBtn = g.containers.length === 1
        ? \`<span class="sep"></span>\${logButton(g.containers[0], true)}\`
        : '';

      return \`<div class="detail-panel">\${controls}\${linkBtn}\${logBtn}</div>\`;
    }

    // Expanded breakdown row for one member of a compose group, aligned with
    // the main table's columns.
    function memberRow(c, idx) {
      const solo = { containers: [c] };
      const tr = document.createElement('tr');
      tr.className = 'detail-row member-row';
      tr.dataset.group = idx;
      tr.innerHTML = \`
        <td data-label="Container"><span class="member-name">\${statusDot(statusColor(c), c.statusText || c.status)}\${esc(c.name)}\${writeWarnMark([c])}</span></td>
        <td data-label="CPU / Mem">\${resourceCell(solo)}</td>
        <td data-label="Current">\${versionCell(solo, 'currentVersion')}</td>
        <td data-label="Latest">\${versionCell(solo, 'latestVersion')}</td>
        <td data-label="Logs">\${logButton(c, false)}</td>
      \`;
      return tr;
    }

    function renderGroup(g, idx) {
      const frag = document.createDocumentFragment();
      const tr = document.createElement('tr');
      const updatable = g.containers.filter(canPullUpdate);
      const anyUpdate = g.containers.some(c => c.updateAvailable);

      const tagChangeNeeded = g.containers.some(
        c => c.updateAvailable && c.pullUpdateAvailable === false
      );
      const badgeTitle = tagChangeNeeded
        ? 'Newer release exists, but the image tag pins an older series - change the tag in the compose file to upgrade'
        : 'Update available, but this container cannot be updated in place';
      const badgeText = tagChangeNeeded ? '↑ tag change' : '↑ Yes';

      const countSuffix = g.containers.length > 1 && updatable.length ? \` (\${updatable.length})\` : '';
      const updateCell = updatable.length
        ? \`<button class="btn-update" onclick="doUpdate(\${idx}, this)">↑ Update\${countSuffix}</button>\`
        : anyUpdate
          ? \`<span class="update-badge" title="\${badgeTitle}">\${badgeText}</span>\`
          : \`<span class="ok">✓</span>\`;

      // Title is now a click-to-expand toggle; the official link moves into
      // the detail panel below.
      const label = \`<span class="container-title" onclick="toggleDetail(\${idx}, this)">\${esc(g.title)}</span>\`;

      // Group dot shows the worst member status; solo rows show their own.
      const worst = g.containers.reduce(
        (acc, c) => STATUS_SEVERITY[statusColor(c)] > STATUS_SEVERITY[acc.color]
          ? { color: statusColor(c), title: \`\${c.name}: \${c.statusText || c.status}\` }
          : acc,
        { color: statusColor(g.containers[0]), title: g.containers[0].statusText || g.containers[0].status }
      );
      // Member status at a glance; names and per-container figures are in
      // the expanded member rows.
      const members = g.containers.length > 1
        ? \`<div class="members">\${g.containers
            .map(c => statusDot(statusColor(c), \`\${c.name}: \${c.statusText || c.status}\`))
            .join('')} \${g.containers.length} containers</div>\`
        : '';

      tr.innerHTML = \`
        <td data-label="Container">
          <div>\${statusDot(worst.color, worst.title)}\${label}\${writeWarnMark(g.containers)}</div>
          \${members}
          <div class="server">\${esc(g.server)}</div>
        </td>
        <td data-label="CPU / Mem">\${resourceCell(g)}</td>
        <td data-label="Current">\${versionCell(g, 'currentVersion')}</td>
        <td data-label="Latest">\${versionCell(g, 'latestVersion')}</td>
        <td data-label="Update">\${updateCell}</td>
      \`;

      const detail = document.createElement('tr');
      detail.className = 'detail-row';
      detail.dataset.group = idx;
      detail.innerHTML = \`<td colspan="5">\${ioPanel(g)}\${detailPanel(g, idx)}</td>\`;

      frag.appendChild(tr);
      if (g.containers.length > 1) {
        g.containers.forEach(c => frag.appendChild(memberRow(c, idx)));
      }
      frag.appendChild(detail);
      return frag;
    }

    function loadContainers() {
      fetch(API_BASE + '/all-containers')
        .then(r => r.json())
        .then(data => {
          const tbody = document.getElementById('tbody');
          tbody.innerHTML = '';
          // Faulted groups first, then groups with updates, then the rest.
          const rank = g =>
            (g.containers.some(c => statusColor(c) === 'red') ? 0 : 2) +
            (g.containers.some(c => c.updateAvailable) ? 0 : 1);
          groups = groupContainers(data.containers).sort((a, b) => rank(a) - rank(b));
          groups.forEach((g, i) => tbody.appendChild(renderGroup(g, i)));
        })
        .catch(e => {
          document.getElementById('tbody').innerHTML =
            \`<tr><td colspan="5" style="color:#f44336;padding:8px">Error: \${e.message}</td></tr>\`;
        });
    }

    // Updates every updatable container of the group, one at a time (they
    // may share networks/volumes — parallel recreates get racy). A compose
    // update covers the whole project, so the first one ends the loop.
    async function doUpdate(idx, btn) {
      const g = groups[idx];
      if (!g) return;
      const targets = g.containers.filter(canPullUpdate);
      btn.disabled = true;

      let failed = 0;
      let recreated = 0;
      let viaCompose = false;
      let composeSkipped = null;
      for (let i = 0; i < targets.length; i++) {
        const c = targets[i];
        btn.innerHTML = targets.length > 1
          ? \`<span class="spinner">⟳</span> \${i + 1}/\${targets.length}\`
          : '<span class="spinner">⟳</span> Updating...';
        try {
          const res = await fetch(\`\${API_BASE}/update/\${encodeURIComponent(c.name)}?server=\${encodeURIComponent(c.server)}\`, {
            method: 'POST',
          });
          const data = await res.json();
          if (!res.ok) {
            failed++;
            showToast(\`\${c.name}: \${data.error || res.statusText}\`, true);
          } else if (data.method === 'compose') {
            // One compose run covers the whole project.
            viaCompose = true;
            recreated = data.recreatedContainers.length;
            break;
          } else {
            if (data.recreated) recreated++;
            composeSkipped = data.composeSkipped || composeSkipped;
          }
        } catch (e) {
          failed++;
          showToast(\`\${c.name}: \${e.message}\`, true);
        }
      }

      if (!failed) {
        const note = composeSkipped ? \` (compose file not used: \${composeSkipped})\` : '';
        if (viaCompose) {
          showToast(recreated
            ? \`\${g.title}: docker compose recreated \${recreated} container\${recreated > 1 ? 's' : ''}\`
            : \`\${g.title}: already matches its compose file - nothing recreated\`);
        } else if (!recreated) {
          // The server pulled but found nothing new (recreated: false).
          showToast(\`\${g.title}: already up to date - nothing new to pull\`);
        } else if (targets.length > 1) {
          showToast(\`\${g.title}: updated \${recreated} of \${targets.length} containers\${note}\`);
        } else {
          showToast(\`\${g.title} updated successfully\${note}\`);
        }
      }
      // Small delay to let Docker settle after restart
      setTimeout(loadContainers, 2000);
    }

    loadContainers();
  </script>
</body>
</html>`);
});

/* ------------------------------------------------------------------ */
/*  /debug/:name — inspect image info for a container by name         */
/* ------------------------------------------------------------------ */

app.get("/debug/:name", async (req, res) => {
  try {
    const containers = await dockerRequest("/containers/json");
    const c = containers.find((c) =>
      c.Names.some((n) => n.replace(/^\//, "") === req.params.name)
    );
    if (!c) return res.status(404).json({ error: "Container not found" });

    const imageInfo = await getImageInfo(c.ImageID);
    res.json({
      containerName: req.params.name,
      imageId: c.ImageID,
      imageName: c.Image,
      containerLabels: c.Labels ?? {},   // labels of the container
      imageLabels: imageInfo?.Config?.Labels ?? {},  // labels of the image
      created: imageInfo?.Created,
      composeDir: extractComposeDir(c.Labels, imageInfo),
      // How /update would run: compose arguments, or why compose is skipped.
      composeUpdate: await resolveComposeTarget(c.Labels),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ------------------------------------------------------------------ */
/*  Start                                                             */
/* ------------------------------------------------------------------ */

app.listen(3000, () => {
  console.log("Docker Status API running on port 3000");
  console.log(`Local label: ${LOCAL_LABEL}`);
  if (REMOTE_SERVERS.length > 0) {
    console.log("Remote servers:", REMOTE_SERVERS.map((s) => `${s.label}=${s.url}`).join(", "));
  } else {
    console.log("No remote servers configured (set REMOTE_SERVERS env var)");
  }
  if (EXCLUDE_IMAGES.length > 0) {
    console.log("Excluding images containing:", EXCLUDE_IMAGES.join(", "));
  }
});
