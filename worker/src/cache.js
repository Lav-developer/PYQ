/**
 * Multi-layer cache for the Cloudflare Worker:
 *
 * 1. Cloudflare Cache API (`caches.default`) — whole origin-neutral GET responses
 *    (checked BEFORE touching Workers KV so warm requests cost 0 KV reads).
 *    Default header: `public, max-age=300, s-maxage=1800, stale-while-revalidate=3600`
 * 2. Workers KV local edge cache (`cacheTtl: 600` on read-only `KV.get()` calls) —
 *    keeps repeated reads inside Cloudflare's edge POP without burning daily KV quota.
 * 3. Single consolidated KV JSON indexes (zero `KV.list()` calls anywhere):
 *    - `pyq:search:index`      (all public PYQs in one compact array)
 *    - `pyq:contributors:list` (all public contributors in one sanitized array)
 *    - `pyq:pending:index`     (all pending admin uploads in one array — 1 KV read)
 * 4. Isolate-local single-flight promise coalescer (`singleFlight`) — merges
 *    concurrent identical cache misses into 1 KV/Firestore lookup.
 * 5. In-memory view counter batcher (`recordBatchedView`) — eliminates per-click
 *    `KV.put()` writes so normal student browsing consumes 0 KV writes.
 *
 * Refresh strategy:
 *  - Cached entries store `_cachedAt` to track when they were built.
 *  - Admin writes (`POST /api/invalidate`, `POST /api/contributors/auto-register`,
 *    `POST /api/admin/cache/purge`) stamp `INVALIDATION` and purge tracked +
 *    canonical edge cache keys via `caches.default.delete(...)`.
 *  - The search index compares `_cachedAt` vs the invalidation timestamp on
 *    each request. If `lastInvalidatedAt >= _cachedAt`, it serves stale data
 *    immediately and triggers a single-flight background rebuild via `ctx.waitUntil`.
 */

const CACHE_NAMESPACE = 'pyq';

export const KV_KEYS = {
  SEARCH_INDEX: `${CACHE_NAMESPACE}:search:index`,
  PYQS_INDEX: `${CACHE_NAMESPACE}:search:index`,
  CONTRIBUTORS: `${CACHE_NAMESPACE}:contributors:list`,
  CONTRIBUTORS_INDEX: `${CACHE_NAMESPACE}:contributors:list`,
  PENDING_INDEX: `${CACHE_NAMESPACE}:pending:index`,
  PYQS_HASHES: 'pyqs:hashes',
  COURSES: `${CACHE_NAMESPACE}:courses:list`,
  HOMEPAGE: `${CACHE_NAMESPACE}:homepage:summary`,
  PYQ_ITEM: (id) => `${CACHE_NAMESPACE}:pyqs:item:${id}`,
  STATS: `${CACHE_NAMESPACE}:stats`,
  INVALIDATION: `${CACHE_NAMESPACE}:invalidation:timestamp`,
  // KV-based rebuild lock — prevents thundering-herd rebuilds across
  // Worker isolates after an invalidation.
  REBUILD_LOCK: `${CACHE_NAMESPACE}:rebuild:lock`,
};

export const DEFAULT_KV_TTL = 300;      // 5 minutes for derived KV documents
export const LONG_KV_TTL = 3600;        // 1 hour for moderately static data
export const VERY_LONG_KV_TTL = 86400;  // 24 hours — items, contributors, pending
// SAFETY FALLBACK ONLY. The search index normally lives for as long as the
// admin wants (invalidated manually). This 7-day hard TTL is the last-resort
// refresh trigger — it must NOT be the primary mechanism.
export const INDEX_HARD_TTL = 7 * 24 * 60 * 60;

// Cloudflare Edge Cache (`caches.default`) policy:
// 5 min browser cache, 30 min edge POP cache, 60 min stale-while-revalidate.
export const EDGE_BROWSER_TTL = 300;
export const EDGE_CDN_TTL = 1800;
export const EDGE_SWR_TTL = 3600;
export const EDGE_CACHE_CONTROL =
  `public, max-age=${EDGE_BROWSER_TTL}, s-maxage=${EDGE_CDN_TTL}, stale-while-revalidate=${EDGE_SWR_TTL}`;

// Sitemap edge cache: 6 hours (21600s), explicitly purged on admin invalidation.
export const SITEMAP_EDGE_TTL = 21600;
export const SITEMAP_CACHE_CONTROL =
  `public, max-age=${SITEMAP_EDGE_TTL}, s-maxage=${SITEMAP_EDGE_TTL}`;

// Workers KV edge read `cacheTtl` (Cloudflare enforces minimum 60 seconds).
export const MIN_KV_CACHE_TTL = 60;
export const KV_READ_CACHE_TTL = 600;
export const INVALIDATION_KV_CACHE_TTL = 60;

// Canonical edge endpoints purged on admin invalidation.
const CANONICAL_EDGE_PATHS = [
  '/api/pyqs',
  '/api/pyqs?all=1',
  '/api/pyqs?limit=20&page=1&sort=newest',
  '/api/contributors',
  '/api/document-types',
  '/api/courses',
  '/api/homepage',
  '/api/stats',
  '/sitemap.xml',
];

// Query params ignored in edge cache keys so trackers/cache-busters cannot
// fragment `caches.default` and trigger extra KV reads.
const IGNORED_CACHE_QUERY_PARAMS = new Set([
  'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'ref', '_', 'cb', 'nocache',
]);

// Bounded set of URLs written into `caches.default` by this isolate so admin
// invalidations can call `caches.default.delete()` on dynamic query & slug keys.
const MAX_TRACKED_EDGE_URLS = 2000;
const trackedEdgeCacheUrls = new Set();

function trackEdgeUrl(url) {
  if (!url) return;
  if (trackedEdgeCacheUrls.size >= MAX_TRACKED_EDGE_URLS && !trackedEdgeCacheUrls.has(url)) {
    const oldest = trackedEdgeCacheUrls.values().next().value;
    if (oldest) trackedEdgeCacheUrls.delete(oldest);
  }
  trackedEdgeCacheUrls.add(url);
}

/**
 * Build an origin-neutral, query-param-sorted GET cache key Request so:
 *  - `?limit=20&page=1` and `?page=1&limit=20` share one cache entry
 *  - tracking params (`utm_*`, `fbclid`, etc.) never bust edge cache
 *  - callers from different allowed `Origin` headers share one edge entry
 *    (CORS headers are attached per-response after `caches.default.match()`).
 */
export function getCacheKey(requestOrUrl) {
  const rawUrl = typeof requestOrUrl === 'string'
    ? requestOrUrl
    : (requestOrUrl && requestOrUrl.url ? requestOrUrl.url : '');
  const u = new URL(rawUrl);
  const kept = [];
  for (const [k, v] of u.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith('utm_') || IGNORED_CACHE_QUERY_PARAMS.has(lower)) continue;
    if (v === '') continue;
    kept.push([k, v]);
  }
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
  u.search = '';
  for (const [k, v] of kept) {
    u.searchParams.append(k, v);
  }
  return new Request(u.toString(), { method: 'GET' });
}

export function shouldBypassCache(request) {
  const url = new URL(request.url);
  return url.searchParams.has('purge');
}

export function setCacheHeaders(
  response,
  {
    maxAge = EDGE_BROWSER_TTL,
    sMaxAge = EDGE_CDN_TTL,
    staleWhileRevalidate = EDGE_SWR_TTL,
    cacheControl = '',
    cacheStatus = '',
    stripCors = false,
  } = {}
) {
  const headers = new Headers(response.headers);
  const cc = cacheControl
    || (staleWhileRevalidate === null || staleWhileRevalidate === false
      ? `public, max-age=${maxAge}, s-maxage=${sMaxAge}`
      : `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`);
  headers.set('Cache-Control', cc);
  if (cacheStatus) {
    headers.set('X-Cache', cacheStatus);
  }
  if (stripCors) {
    headers.delete('Access-Control-Allow-Origin');
    headers.delete('Access-Control-Allow-Credentials');
    headers.delete('Vary');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Look up a GET request in Cloudflare's Edge Cache (`caches.default`) BEFORE
 * touching Workers KV. Returns a cloned Response stamped with `X-Cache: HIT`,
 * or `null` on miss / cache API unavailability.
 */
export async function getFromEdgeCache(request) {
  if (typeof caches === 'undefined' || !caches.default) return null;
  try {
    const cache = caches.default;
    const cacheKey = getCacheKey(request);
    const cached = await cache.match(cacheKey);
    if (!cached) return null;
    const headers = new Headers(cached.headers);
    headers.set('X-Cache', 'HIT');
    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers,
    });
  } catch (err) {
    console.warn('Edge cache read failed:', err.message);
    return null;
  }
}

/**
 * Store a successful (`200 OK`) GET response in Cloudflare's Edge Cache
 * (`caches.default`) with `EDGE_CACHE_CONTROL`. Never caches 4xx/5xx errors.
 */
export async function setEdgeCache(request, response, options = {}) {
  if (typeof caches === 'undefined' || !caches.default) return;
  if (!response || response.status !== 200) return;
  try {
    const opts = typeof options === 'number'
      ? { maxAge: options, sMaxAge: Math.max(options, EDGE_CDN_TTL), staleWhileRevalidate: EDGE_SWR_TTL }
      : options;
    const cache = caches.default;
    const cacheKey = getCacheKey(request);
    const storable = setCacheHeaders(response.clone(), {
      maxAge: opts.maxAge ?? EDGE_BROWSER_TTL,
      sMaxAge: opts.sMaxAge ?? EDGE_CDN_TTL,
      staleWhileRevalidate: opts.staleWhileRevalidate !== undefined ? opts.staleWhileRevalidate : EDGE_SWR_TTL,
      cacheControl: opts.cacheControl || '',
      stripCors: true,
    });
    storable.headers.delete('X-Cache');
    await cache.put(cacheKey, storable);
    trackEdgeUrl(cacheKey.url);
  } catch (err) {
    console.warn('Edge cache write failed:', err.message);
  }
}

/**
 * Delete matching entries from Cloudflare's Edge Cache (`caches.default`).
 * Supports explicit `paths`, `prefixes`, or `all: true` (used on admin writes).
 */
export async function purgeEdgeCache({ origin = '', paths = [], prefixes = [], all = false } = {}) {
  if (typeof caches === 'undefined' || !caches.default) return 0;
  const cache = caches.default;
  const targets = new Set();

  const normalizedOrigin = origin ? String(origin).replace(/\/+$/, '') : '';

  if (all && normalizedOrigin) {
    for (const p of CANONICAL_EDGE_PATHS) {
      targets.add(getCacheKey(`${normalizedOrigin}${p}`).url);
    }
  }
  for (const p of paths) {
    if (!p) continue;
    const raw = /^https?:\/\//i.test(p) ? p : (normalizedOrigin ? `${normalizedOrigin}${p.startsWith('/') ? p : `/${p}`}` : '');
    if (raw) targets.add(getCacheKey(raw).url);
  }

  for (const tracked of trackedEdgeCacheUrls) {
    if (all) {
      targets.add(tracked);
      continue;
    }
    try {
      const pathname = new URL(tracked).pathname;
      if (paths.some((p) => pathname === p || tracked === p)
        || prefixes.some((pref) => pathname.startsWith(pref))) {
        targets.add(tracked);
      }
    } catch {
      // ignore malformed URL
    }
  }

  let deleted = 0;
  for (const url of targets) {
    try {
      const req = new Request(url, { method: 'GET' });
      if (typeof cache.delete === 'function') {
        await cache.delete(req);
      } else if (cache.store && typeof cache.store.delete === 'function') {
        // Test MockCache fallback when `.delete()` is not implemented.
        cache.store.delete(req.url);
      }
      trackedEdgeCacheUrls.delete(url);
      deleted += 1;
    } catch (err) {
      console.warn(`Edge cache purge failed for ${url}:`, err.message);
    }
  }
  return deleted;
}

export function getTrackedEdgeCacheCount() {
  return trackedEdgeCacheUrls.size;
}

// ── Single-flight concurrent request deduplication ─────────────────
// Coalesces simultaneous identical KV/Firestore reads inside a single isolate
// so bursts of parallel hits only trigger 1 backend lookup.
const inFlightRequests = new Map();

export function singleFlight(key, factory) {
  const existing = inFlightRequests.get(key);
  if (existing) return existing;

  const promise = (async () => factory())().finally(() => {
    inFlightRequests.delete(key);
  });
  inFlightRequests.set(key, promise);
  return promise;
}

// ── In-memory batched view counter (0 KV writes on normal browsing) ─
// Accumulates per-paper view increments in isolate memory and only triggers
// an optional flush callback once a paper reaches `VIEW_FLUSH_THRESHOLD`.
export const VIEW_FLUSH_THRESHOLD = 25;
const MAX_VIEW_BUFFER_KEYS = 2000;
const viewBuffer = new Map();

export async function recordBatchedView(id, { flushThreshold = VIEW_FLUSH_THRESHOLD, onFlush = null } = {}) {
  const key = String(id || '').trim();
  if (!key) return { buffered: 0, flushed: false, flushDelta: 0 };

  if (viewBuffer.size >= MAX_VIEW_BUFFER_KEYS && !viewBuffer.has(key)) {
    const oldest = viewBuffer.keys().next().value;
    if (oldest) viewBuffer.delete(oldest);
  }

  const next = (viewBuffer.get(key) || 0) + 1;
  if (next >= flushThreshold) {
    viewBuffer.delete(key);
    if (typeof onFlush === 'function') {
      await onFlush(key, next);
    }
    return { buffered: 0, flushed: true, flushDelta: next };
  }

  viewBuffer.set(key, next);
  return { buffered: next, flushed: false, flushDelta: 0 };
}

export function getBufferedViewCount(id) {
  return viewBuffer.get(String(id || '').trim()) || 0;
}

export function resetViewBuffer() {
  viewBuffer.clear();
}

// ── KV storage availability ────────────────────────────────────────
// KV reads/writes can fail independently of application logic (most commonly
// because the free-tier daily PUT quota is exhausted and Cloudflare answers
// with HTTP 429). These flags are observations only — they never change a
// response by themselves. `search.js` uses them to decide whether it may reuse
// its short-lived isolate copy of the search index instead of re-sweeping
// Firestore on every request while KV cannot store the rebuilt index.
const KV_FAILURE_MEMORY_MS = 5 * 60 * 1000;
let kvWriteUnavailable = false;
let kvReadFailedAt = 0;

/**
 * True when the last KV write was rejected, or a KV read failed within the
 * recent past. Used as a fallback hint, never as an authorization signal.
 */
export function isKVStorageUnavailable() {
  return kvWriteUnavailable
    || (kvReadFailedAt > 0 && (Date.now() - kvReadFailedAt) < KV_FAILURE_MEMORY_MS);
}

/** Forget observed KV failures and isolate tracking (used by tests). */
export function resetKVAvailabilityState() {
  kvWriteUnavailable = false;
  kvReadFailedAt = 0;
  trackedEdgeCacheUrls.clear();
  inFlightRequests.clear();
  viewBuffer.clear();
}

/**
 * Read a JSON document from Workers KV with Cloudflare POP edge `cacheTtl`
 * (default 600s, strictly clamped to >= 60s per Cloudflare KV requirements).
 * Using `{ type: 'json', cacheTtl }` prevents repeated local POP reads from
 * counting against daily Workers KV read limits.
 */
export async function getFromKV(key, { cacheTtl = KV_READ_CACHE_TTL } = {}) {
  if (typeof PYQ_CACHE === 'undefined') return null;
  const safeTtl = Math.max(MIN_KV_CACHE_TTL, Math.floor(Number(cacheTtl) || KV_READ_CACHE_TTL));
  try {
    const value = await PYQ_CACHE.get(key, { type: 'json', cacheTtl: safeTtl });
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'string') return JSON.parse(value);
    return value;
  } catch (err) {
    kvReadFailedAt = Date.now();
    console.warn(`KV read failed for ${key}:`, err.message);
    return null;
  }
}

export async function setKV(key, data, ttlSeconds = DEFAULT_KV_TTL) {
  if (typeof PYQ_CACHE === 'undefined') return;
  try {
    const value = JSON.stringify(data);
    if (ttlSeconds === null || ttlSeconds === 0) {
      await PYQ_CACHE.put(key, value);
    } else {
      await PYQ_CACHE.put(key, value, { expirationTtl: ttlSeconds });
    }
    kvWriteUnavailable = false;
  } catch (err) {
    kvWriteUnavailable = true;
    console.warn(`KV write failed for ${key}:`, err.message);
  }
}

export async function deleteKV(key) {
  if (typeof PYQ_CACHE === 'undefined') return;
  try {
    await PYQ_CACHE.delete(key);
  } catch (err) {
    console.warn(`KV delete failed for ${key}:`, err.message);
  }
}

/**
 * Return the most recent global invalidation timestamp as a number
 * (ms since epoch). Uses `cacheTtl: 60` (Cloudflare KV minimum) so rapid reads
 * inside a POP do not multiply KV read operations.
 */
export async function getInvalidationTimestamp() {
  if (typeof PYQ_CACHE === 'undefined') return 0;
  try {
    const ts = await PYQ_CACHE.get(KV_KEYS.INVALIDATION, {
      type: 'text',
      cacheTtl: INVALIDATION_KV_CACHE_TTL,
    });
    if (ts === null || ts === undefined || ts === '') return 0;
    const n = typeof ts === 'number' ? ts : parseInt(String(ts), 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Acquire (or wait for) a cross-isolate rebuild lock. Returns true if this
 * caller should run the rebuild, false if another isolate is already running
 * it. The lock auto-expires after a safe duration to prevent wedged locks.
 */
export async function acquireRebuildLock(ttlSeconds = 60) {
  if (typeof PYQ_CACHE === 'undefined') return true;
  try {
    const existing = await PYQ_CACHE.get(KV_KEYS.REBUILD_LOCK, 'text');
    if (existing && Number(existing) > Date.now() - ttlSeconds * 1000) {
      return false;
    }
    await PYQ_CACHE.put(
      KV_KEYS.REBUILD_LOCK,
      String(Date.now()),
      { expirationTtl: ttlSeconds }
    );
    return true;
  } catch (err) {
    console.warn('Rebuild lock error:', err.message);
    return true; // Fail open: if we can't lock, allow the rebuild
  }
}

export async function releaseRebuildLock() {
  await deleteKV(KV_KEYS.REBUILD_LOCK);
}

/**
 * Inform the cache that a bulk refresh should happen on next read, and purge
 * Cloudflare Edge Cache (`caches.default`) so admin changes appear immediately.
 *
 * IMPORTANT: this does NOT delete `SEARCH_INDEX`. The Worker serves the stale
 * index to the very next request (stale-while-revalidate) and triggers a
 * single-flight background rebuild via `runBackgroundRebuild`.
 */
export async function invalidateAll(origin = '') {
  const timestamp = Date.now().toString();

  if (typeof PYQ_CACHE !== 'undefined') {
    await PYQ_CACHE.put(KV_KEYS.INVALIDATION, timestamp);
  }

  const derivedKeysToClear = [
    KV_KEYS.CONTRIBUTORS,
    KV_KEYS.PENDING_INDEX,
    KV_KEYS.COURSES,
    KV_KEYS.HOMEPAGE,
    KV_KEYS.STATS,
  ];

  for (const key of derivedKeysToClear) {
    await deleteKV(key);
  }

  await purgeEdgeCache({ origin, all: true });

  console.log(`Cache invalidated at ${timestamp} (stale-while-revalidate + edge purge)`);
}

export { KV_KEYS as KEYS };
