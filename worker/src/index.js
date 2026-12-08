import {
  DOCUMENT_TYPES,
  documentTypeLabel,
  readDocumentType,
  validateDocumentType,
} from './document-types.js';
/**
 * DSMNRU PYQ Archive — Cloudflare Worker API
 *
 * Routes:
 *   GET /api/health          — Health check
 *   GET /api/pyqs            — List PYQs (pagination, sorting, filters)
 *   GET /api/pyqs/search     — Search PYQs
 *   GET /api/pyqs/:id        — Single PYQ detail (PII-sanitized public doc)
 *   GET /api/contributors    — Contributors list (PII-sanitized: names & points only)
 *   GET /api/courses         — Course catalog
 *   GET /api/homepage        — Homepage summary (recent, trending, course counts)
 *   GET /api/stats           — Aggregated stats
 *   POST /api/upload         — Public upload validation & staging proxy (rate-limited,
 *                             strict MIME/magic-byte check, <= 10 MB, consent flags)
 *   POST /api/report         — Public broken-link / PYQ request / Copyright & Privacy
 *                             Takedown notice (no login required, rate-limited,
 *                             IT Rules 2021 24h ack email via Resend)
 *   GET /api/user/export     — DPDP Act Data Principal right to access (JSON export,
 *                             authenticated Firebase user token, no-store)
 *   POST|DELETE /api/user/delete — DPDP Act Data Principal right to erasure (erases/
 *                             anonymizes Firestore records + deletes Firebase Auth user)
 *   POST /api/invalidate     — Invalidate cache (Firebase admin-token only)
 *   POST /api/notify         — Send FCM push to Android `all_users` topic
 *                             (Firebase admin-token only, validated body)
 *   POST /api/email/submission-received — Resend receipt to the student +
 *                             review alert to ADMIN_EMAIL (public, validated,
 *                             rate-limited; called after a pendingUploads
 *                             document was already created successfully)
 *   POST /api/email/approved — Resend "approved +10 points" to the student
 *                             (Firebase admin-token only)
 *   POST /api/email/rejected — Resend the rejection outcome to the student
 *                             (Firebase admin-token only)
 *   GET /pyq/:slug           — Server-rendered, crawlable public PYQ page
 *   GET /sitemap.xml         — Dynamic sitemap from the KV search index
 *
 * Cache refresh strategy:
 *  - Each handler that needs the search index calls `ensureFreshIndex(ctx)`.
 *    On a hit, return the cached index. On a miss OR on a stale entry
 *    (strictly marked by an admin invalidation timestamp), the handler
 *    returns the stale data immediately and `ctx.waitUntil`-schedules a
 *    single-flight background rebuild. The response itself never waits for
 *    the rebuild — the next request sees fresh data.
 *  - There is NO short fixed-clock full-rebuild under normal traffic.
 *    The previous "every 10 minutes rebuild the entire PYQ collection" was
 *    removed. A 7-day hard TTL in cache.js acts as a safety fallback only.
 *  - Within a single request, endpoints do NOT perform duplicate Firestore
 *    collection reads. `/api/homepage` derives everything from the search
 *    index and contributors are read only by `/api/contributors`.
 */

import {
  getDocument,
  getAllDocuments,
  runQuery,
  createDocument,
  updateDocumentFields,
  deleteDocument,
  deleteFirebaseAuthUser,
} from './firestore.js';
import {
  KV_KEYS, getFromKV, setKV, deleteKV, getInvalidationTimestamp,
  getCacheKey, getFromEdgeCache, setEdgeCache, purgeEdgeCache,
  setCacheHeaders, shouldBypassCache, singleFlight, recordBatchedView,
  invalidateAll,
  EDGE_CACHE_CONTROL,
  SITEMAP_EDGE_TTL,
  SITEMAP_CACHE_CONTROL,
  KV_READ_CACHE_TTL,
  MIN_KV_CACHE_TTL,
  VERY_LONG_KV_TTL,
  VIEW_FLUSH_THRESHOLD,
} from './cache.js';
import {
  getSearchIndex, searchIndex,
  getRecentItems, getTrendingItems, getCourseCounts,
  getItemById, getItemBySlug, assignCanonicalSlugs, isPublicIndexItem,
  isPublicPyq, runBackgroundRebuild,
} from './search.js';
import {
  checkRateLimit, enforceDistributedRateLimit, getClientIP, normalizeEndpoint,
} from './rateLimit.js';
import {
  sanitizeSearchQuery, parsePagination, validateSort,
  validateFilters, isValidDocId, parseJSONBody,
  MAX_UPLOAD_FILE_SIZE_BYTES,
  validateUploadFile, validateUploadMetadata,
  validatePublicReportPayload,
  sanitizePublicPyq, sanitizePublicContributor,
  parseContributorIdentity, validateAutoRegisterContributorPayload,
  normalizeRewardEmail, rewardAccountKey,
} from './validation.js';
import {
  NOTIFICATION_TOPIC, validateNotificationPayload, sendTopicNotification,
} from './fcm.js';
import {
  validateSubmissionReceivedPayload,
  validateReviewEmailPayload,
  sendSubmissionReceivedEmails,
  sendApprovedEmail,
  sendRejectedEmail,
  sendGrievanceNotificationEmails,
} from './email.js';
import { handleOptions, withCors, SECURITY_HEADERS } from './cors.js';
import { isSafePyqSlug } from './slug.js';
import {
  PUBLIC_SITE_ORIGIN,
  createSeoPaper,
  getRelatedIndexItems,
  renderSeoPaperHtml,
  renderPyqNotFoundPage,
  renderPyqUnavailablePage,
  renderSitemapXml,
} from './seo.js';
import { jwtVerify, createRemoteJWKSet } from 'jose';
// ─── Firebase ID Token Verification ───────────────────────────────

const FIREBASE_PROJECT_ID = 'dsmnru-data';

// The interactive shell remains authored in paper.html. The Worker fetches
// that one static shell and fills its explicit SEO markers; no paper-specific
// files are generated or stored. This small isolate-local cache avoids a
// static-origin request for every crawl without writing another KV key.
const PAPER_TEMPLATE_URL = `${PUBLIC_SITE_ORIGIN}/paper.html`;
const PAPER_TEMPLATE_TTL_MS = 5 * 60 * 1000;
let paperTemplate = '';
let paperTemplateCachedAt = 0;
let paperTemplatePromise = null;

async function getPaperTemplate() {
  const isFresh = paperTemplate && (Date.now() - paperTemplateCachedAt < PAPER_TEMPLATE_TTL_MS);
  if (isFresh) return paperTemplate;
  if (paperTemplatePromise) return paperTemplatePromise;

  paperTemplatePromise = (async () => {
    const response = await fetch(PAPER_TEMPLATE_URL, {
      headers: { Accept: 'text/html' },
    });
    if (!response.ok) {
      throw new Error(`Unable to load paper template: ${response.status}`);
    }

    const template = await response.text();
    // Fail closed rather than accidentally returning an unpersonalized,
    // generic page if the static template and Worker deploy are out of sync.
    if (!template.includes('id="seoPaperContent"') || !template.includes('id="paperSeoBootstrap"')) {
      throw new Error('Paper template is missing SEO markers');
    }

    paperTemplate = template;
    paperTemplateCachedAt = Date.now();
    return paperTemplate;
  })();

  try {
    return await paperTemplatePromise;
  } finally {
    paperTemplatePromise = null;
  }
}

const FIREBASE_JWKS = createRemoteJWKSet(
  new URL(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  )
);

async function verifyFirebaseUserToken(request) {
  const authHeader = request.headers.get('Authorization');

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.slice(7).trim();

  if (!token) {
    return null;
  }

  try {
    const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
    });

    // Firebase user must have a valid UID.
    if (!payload.sub || typeof payload.sub !== 'string') {
      return null;
    }

    return payload;
  } catch (error) {
    console.warn(
      'Firebase ID token verification failed:',
      error.message
    );
    return null;
  }
}

async function verifyFirebaseAdminToken(request) {
  const payload = await verifyFirebaseUserToken(request);
  if (!payload) return null;

  // Only Firebase users with admin:true may execute admin actions.
  if (payload.admin !== true) {
    return null;
  }

  return payload;
}

// ─── Bot & Scraper Shield + Edge Cache Helper ────────────────────

const BLOCKED_SCANNER_UA_RE = /\b(sqlmap|nikto|masscan|zgrab|nmap|acunetix|wpscan|dirbuster|gobuster|nuclei|nessus|openvas|hydra)\b/i;
const THROTTLED_BOT_UA_RE = /\b(ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|bytespider|gptbot|ccbot|claudebot|amazonbot|dataforseobot|scrapy|httrack|webcopier|phantomjs|headlesschrome|mj12|blexbot|sogou|yandexbot)\b/i;

function classifyApiBot(request) {
  const ua = request.headers.get('User-Agent') || '';
  if (!ua) return 'normal';
  if (BLOCKED_SCANNER_UA_RE.test(ua)) return 'scanner';
  if (THROTTLED_BOT_UA_RE.test(ua)) return 'scraper';
  return 'normal';
}

function scheduleEdgePut(ctx, request, response, options) {
  const promise = setEdgeCache(request, response, options);
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(promise);
    return null;
  }
  return promise;
}

/**
 * Check Cloudflare's Edge Cache (`caches.default`) BEFORE touching Workers KV.
 *  - Cache HIT  -> returns immediately with `X-Cache: HIT` (0 KV ops).
 *  - Cache MISS -> coalesces concurrent misses with `singleFlight()`, adds
 *                  `Cache-Control: public, max-age=300, s-maxage=1800, stale-while-revalidate=3600`
 *                  and `X-Cache: MISS`, and stores HTTP 200 responses via `ctx.waitUntil`.
 */
async function withEdgeCache(request, ctx, producer, { botClass = 'normal', ip = 'unknown' } = {}) {
  const cached = await getFromEdgeCache(request);
  if (cached) {
    return cached;
  }

  // Aggressive scrapers / AI crawlers hitting uncached /api/* permutations get
  // a strict isolate-local cap (0 KV writes) so they cannot exhaust KV reads.
  if (botClass === 'scraper') {
    const botCheck = await checkRateLimit(ip, 'bot');
    if (!botCheck.allowed) {
      return new Response(JSON.stringify({
        error: 'Too many automated API requests. Please slow down.',
        retryAfter: 300,
      }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Retry-After': '300',
          'X-Cache': 'BYPASS',
          ...SECURITY_HEADERS,
        },
      });
    }
  }

  const cacheKeyUrl = getCacheKey(request).url;
  const serialized = await singleFlight(`edge:${cacheKeyUrl}`, async () => {
    const raw = await producer();
    const body = await raw.text();
    const headers = Array.from(raw.headers.entries());
    const response = new Response(body, {
      status: raw.status,
      statusText: raw.statusText,
      headers,
    });
    if (response.status === 200) {
      const decorated = setCacheHeaders(response, { cacheStatus: 'MISS' });
      const pendingPut = scheduleEdgePut(ctx, request, decorated);
      if (pendingPut) await pendingPut;
      return {
        body,
        status: decorated.status,
        statusText: decorated.statusText,
        headers: Array.from(decorated.headers.entries()),
      };
    }
    return {
      body,
      status: response.status,
      statusText: response.statusText,
      headers,
    };
  });

  return new Response(serialized.body, {
    status: serialized.status,
    statusText: serialized.statusText,
    headers: serialized.headers,
  });
}

// Track whether `KV_KEYS.PENDING_INDEX` has been populated in this isolate so
// anonymous upload floods don't burn unnecessary KV deletes when cold.
let pendingIndexKnownWarm = false;

// ─── Request Handler ─────────────────────────────────────────────

async function handleRequest(request, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === 'OPTIONS') {
    return handleOptions(request);
  }

  if (path === '/api/health' && method === 'GET') {
    return withCors(request, jsonResponse({ status: 'ok', timestamp: new Date().toISOString() }));
  }

  // Netlify rewrites public /pyq/* and /sitemap.xml requests to this Worker.
  // Do not run these crawl routes through the KV rate limiter: Netlify's
  // external rewrite does not reliably preserve an individual crawler IP, and
  // a limiter write per rendered page would be needless KV traffic. These
  // routes expose only public index metadata and are served edge-first.
  if (method === 'GET' && path === '/sitemap.xml') {
    try {
      return await handleSitemap(request, ctx);
    } catch (err) {
      console.error('Error handling dynamic sitemap:', err.message);
      return sitemapUnavailableResponse();
    }
  }

  if (method === 'GET' && path.startsWith('/pyq/')) {
    try {
      return await withEdgeCache(request, ctx, () => handlePyqPage(path, ctx));
    } catch (err) {
      console.error(`Error handling SEO page ${path}:`, err.message);
      return renderPyqUnavailablePage();
    }
  }

  // Bot & vulnerability-scanner shield on /api/* (0 KV ops).
  const botClass = classifyApiBot(request);
  if (botClass === 'scanner') {
    return withCors(request, jsonResponse({ error: 'Forbidden' }, 403));
  }
  if (botClass === 'scraper' && method !== 'GET') {
    return withCors(request, jsonResponse({ error: 'Forbidden' }, 403));
  }

  // Writable API routes: admin actions, email notifications, public upload &
  // report/takedown routes (rate-limited + strictly validated), and
  // authenticated DPDP Act user erasure (`POST` / `DELETE /api/user/delete`).
  const POST_ROUTES = new Set([
    '/api/invalidate',
    '/api/admin/cache/purge',
    '/api/admin/hashes',
    '/api/notify',
    '/api/contributors/auto-register',
    '/api/pyqs/view',
    '/api/email/submission-received',
    '/api/email/approved',
    '/api/email/rejected',
    '/api/upload',
    '/api/report',
    '/api/user/delete',
  ]);
  const DELETE_ROUTES = new Set([
    '/api/user/delete',
    '/api/admin/hashes',
  ]);
  const methodAllowed =
    method === 'GET'
    || (method === 'POST' && POST_ROUTES.has(path))
    || (method === 'DELETE' && DELETE_ROUTES.has(path));
  if (!methodAllowed) {
    return withCors(request, jsonResponse({ error: 'Method not allowed' }, 405));
  }

  // Tier-1 rate limiting (isolate-local, zero KV operations).
  //
  // The previous limiter wrote a KV counter for every request, which is what
  // exhausted the free-tier daily PUT allowance. Public reads are now guarded
  // by an in-isolate counter; only sensitive/expensive endpoints keep a
  // KV-backed distributed counter, and that one is applied *after* the admin
  // token is verified inside the handler (see enforceDistributedRateLimit).
  const ip = getClientIP(request);
  const endpoint = normalizeEndpoint(url);
  const rateCheck = await checkRateLimit(ip, endpoint);
  if (!rateCheck.allowed) {
    console.log(`Rate limit exceeded for ${ip} on ${endpoint}`);
    return withCors(request, rateLimitedResponse(rateCheck));
  }


  // Route (public GET endpoints are wrapped in `caches.default` BEFORE KV).
  const cacheOpts = { botClass, ip };
  let response;
  try {
    if (path === '/api/pyqs' && method === 'GET') {
      response = await withEdgeCache(request, ctx, () => handlePyqsList(url, ctx), cacheOpts);
    } else if (path === '/api/pyqs/search' && method === 'GET') {
      response = await withEdgeCache(request, ctx, () => handlePyqsSearch(url, ctx), cacheOpts);
    } else if (path === '/api/pyqs/view' && method === 'POST') {
      response = await handlePyqBatchedView(request);
    } else if (path.match(/^\/api\/pyqs\/([^\/]+)$/) && method === 'GET') {
      const id = decodeURIComponent(path.match(/^\/api\/pyqs\/([^\/]+)$/)[1]);
      response = await withEdgeCache(request, ctx, () => handlePyqsSingle(id), cacheOpts);
    } else if (path === '/api/contributors' && method === 'GET') {
      response = await withEdgeCache(request, ctx, () => handleContributors(), cacheOpts);
    } else if (path === '/api/contributors/auto-register' && method === 'POST') {
      response = await handleAutoRegisterContributor(request);
    } else if (path === '/api/document-types' && method === 'GET') {
      response = await withEdgeCache(request, ctx, () => handleDocumentTypes(), cacheOpts);
    } else if (path === '/api/courses' && method === 'GET') {
      response = await withEdgeCache(request, ctx, () => handleCourses(), cacheOpts);
    } else if (path === '/api/homepage' && method === 'GET') {
      response = await withEdgeCache(request, ctx, () => handleHomepage(ctx), cacheOpts);
    } else if (path === '/api/stats' && method === 'GET') {
      response = await withEdgeCache(request, ctx, () => handleStats(ctx), cacheOpts);
    } else if (path === '/api/check-hash' && method === 'GET') {
      response = await handleCheckHash(url);
    } else if (path === '/api/admin/hashes' && method === 'POST') {
      response = await handleAdminUpsertHash(request);
    } else if (path === '/api/admin/hashes' && method === 'DELETE') {
      response = await handleAdminDeleteHash(request, url);
    } else if (path === '/api/admin/pending' && method === 'GET') {
      response = await handleAdminPendingIndex(request);
    } else if (path === '/api/admin/cache/purge' && method === 'POST') {
      response = await handleAdminCachePurge(request);
    } else if (path === '/api/user/export' && method === 'GET') {
      response = await handleUserExport(request);
    } else if (path === '/api/user/delete' && (method === 'POST' || method === 'DELETE')) {
      response = await handleUserDelete(request);
    } else if (path === '/api/upload' && method === 'POST') {
      response = await handlePublicUpload(request);
    } else if (path === '/api/report' && method === 'POST') {
      response = await handlePublicReport(request);
    } else if (path === '/api/invalidate' && method === 'POST') {
      response = await handleInvalidate(request);
    } else if (path === '/api/notify' && method === 'POST') {
      response = await handleNotify(request);
    } else if (path === '/api/email/submission-received' && method === 'POST') {
      response = await handleSubmissionReceivedEmail(request);
    } else if (path === '/api/email/approved' && method === 'POST') {
      response = await handleReviewStatusEmail(request, 'approved');
    } else if (path === '/api/email/rejected' && method === 'POST') {
      response = await handleReviewStatusEmail(request, 'rejected');
    } else {
      response = jsonResponse({ error: 'Not found' }, 404);
    }
  } catch (err) {
    console.error(`Error handling ${path}:`, err.message);
    response = jsonResponse({ error: 'Internal server error', message: err.message }, 500);
  }

  // Wrap with CORS headers (applied after edge cache lookup so one cached
  // entry safely serves every allowed Origin).
  response = withCors(request, response);


  return response;
}

// ─── Helpers shared by list/search/homepage/stats handlers ─────────

/**
 * Return a search index and (non-blocking) trigger a rebuild if the
 * stored index is stale. The caller immediately services the response;
 * the rebuild happens via `ctx.waitUntil` after the response is sent.
 *
 * Only ONE rebuild is ever in-flight per Worker isolate (deduped by
 * `runBackgroundRebuild`) and across isolates (KV lock in cache.js).
 */
async function ensureFreshIndex(ctx) {
  return singleFlight('kv:search_index', async () => {
    const result = await getSearchIndex();
    // An older index without explicit public state fails closed on public
    // responses while the usual background schema rebuild classifies records.
    assignCanonicalSlugs(result.index);
    if (result.needsBackgroundRebuild && ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(runBackgroundRebuild());
    }
    const items = result.index.items.filter(isPublicIndexItem);
    return { ...result.index, items, count: items.length };
  });
}

// ─── Route Handlers ──────────────────────────────────────────────

async function handlePyqsList(url, ctx) {
  let type = '';
  try { if (url.searchParams.get('type')) type = validateDocumentType(url.searchParams.get('type')); }
  catch (error) { return jsonResponse({ error: error.message }, 400); }
  const { page, limit } = parsePagination(url.searchParams);
  const sort = validateSort(url.searchParams.get('sort'));
  const filters = validateFilters(url.searchParams);
  const wantAll = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';

  const index = await ensureFreshIndex(ctx);
  if (!index || !index.items || index.items.length === 0) {
    return jsonResponse({
      items: [],
      total: 0,
      page: 1,
      limit: wantAll ? 0 : limit,
      totalPages: 0,
      complete: true,
    }, 200);
  }

  if (wantAll) {
    const allResult = searchIndex(index, {
      type,
      query: '',
      course: filters.course,
      semester: filters.semester,
      session: filters.session,
      year: filters.year,
      sort,
      page: 1,
      limit: Math.max(1, index.items.length),
    });
    const mapped = mapIndexItems(allResult.items);
    return jsonResponse({
      items: mapped,
      total: allResult.total,
      page: 1,
      limit: mapped.length,
      totalPages: 1,
      complete: true,
    }, 200);
  }

  const result = searchIndex(index, {
    type,
    query: '',
    course: filters.course,
    semester: filters.semester,
    session: filters.session,
    year: filters.year,
    sort,
    page,
    limit,
  });

  const mapped = mapIndexItems(result.items);
  return jsonResponse({
    items: mapped,
    total: result.total,
    page: result.page,
    limit: result.limit,
    totalPages: result.totalPages,
    complete: result.page === 1 && mapped.length >= result.total,
  }, 200);
}

async function handlePyqsSearch(url, ctx) {
  let type = '';
  try { if (url.searchParams.get('type')) type = validateDocumentType(url.searchParams.get('type')); }
  catch (error) { return jsonResponse({ error: error.message }, 400); }
  const query = sanitizeSearchQuery(url.searchParams.get('q') || '');
  const course = url.searchParams.get('course') || '';
  const semester = url.searchParams.get('semester') || '';
  const session = url.searchParams.get('session') || '';
  const year = url.searchParams.get('year') || '';
  const sort = validateSort(url.searchParams.get('sort'));
  const { page, limit } = parsePagination(url.searchParams);

  if (query && query.length < 2) {
    return jsonResponse({ error: 'Search query must be at least 2 characters' }, 400);
  }

  const index = await ensureFreshIndex(ctx);
  if (!index || !index.items || index.items.length === 0) {
    return jsonResponse({ items: [], total: 0, page, limit, totalPages: 0 }, 200);
  }

  const result = searchIndex(index, {
    type,
    query,
    course,
    semester,
    session,
    year,
    sort,
    page,
    limit,
  });

  return jsonResponse({
    items: mapIndexItems(result.items),
    total: result.total,
    page: result.page,
    limit: result.limit,
    totalPages: result.totalPages,
  }, 200);
}

const PYQ_ITEM_CACHE_VERSION = 1;

function unpackPyqItemCache(value) {
  // Raw documents are the legacy KV representation. They remain readable
  // until the next admin invalidation, when they are safely revalidated.
  if (value && value._pyqItemCacheVersion === PYQ_ITEM_CACHE_VERSION
    && value.document && typeof value.document === 'object') {
    return {
      document: value.document,
      cachedAt: Number(value.cachedAt) || 0,
    };
  }
  return { document: value, cachedAt: 0 };
}

/**
 * Read one full PYQ with the existing KV-first policy. Both the JSON detail
 * endpoint and the server-rendered page use this helper, so a warm item cache
 * never causes a Firestore request. A global admin invalidation intentionally
 * makes older per-item entries stale: this prevents a warm pre-change document
 * from being SSR-rendered as public after it was made private.
 */
async function getPyqItem(id) {
  return singleFlight(`kv:item:${id}`, async () => {
    const kvKey = KV_KEYS.PYQ_ITEM(id);
    const cached = unpackPyqItemCache(await getFromKV(kvKey));
    if (cached.document) {
      const invalidatedAt = await getInvalidationTimestamp();
      if (!invalidatedAt || cached.cachedAt > invalidatedAt) {
        console.log(`KV cache HIT for item: ${id}`);
        return cached.document;
      }
      console.log(`KV cache STALE after invalidation for item: ${id}`);
    }

    console.log(`KV cache MISS for item: ${id} — fetching from Firestore`);
    const doc = await getDocument('pyqs', id);
    if (!doc) return null;

    // 24-hour TTL (revalidated immediately on admin invalidation via invalidatedAt)
    // eliminates repeated hourly KV PUTs across crawled papers.
    await setKV(kvKey, {
      _pyqItemCacheVersion: PYQ_ITEM_CACHE_VERSION,
      cachedAt: Date.now(),
      document: doc,
    }, VERY_LONG_KV_TTL);
    return doc;
  });
}

/**
 * A legacy paper.html URL can receive a correct canonical tag after client
 * hydration without forcing an index rebuild. This is a KV read only; when
 * the index is cold or predates explicit public-state fields, we leave the
 * legacy page's existing noindex fallback.
 */
async function getCachedSeoSlugForId(id) {
  const index = await getFromKV(KV_KEYS.SEARCH_INDEX);
  if (!index || !Array.isArray(index.items)) return '';

  assignCanonicalSlugs(index);
  const item = getItemById(index, id);
  return item && isPublicIndexItem(item) && isSafePyqSlug(item.sl) ? item.sl : '';
}

async function handlePyqsSingle(id) {
  if (!isValidDocId(id)) {
    return jsonResponse({ error: 'Invalid document ID' }, 400);
  }

  const doc = await getPyqItem(id);
  if (!doc || !isPublicPyq(doc)) {
    return jsonResponse({ error: 'PYQ not found' }, 404);
  }

  // Never attach a crawlable canonical slug to an explicitly non-public
  // document, even if a stale compact index still has its old public state.
  const seoSlug = isPublicPyq(doc) ? await getCachedSeoSlugForId(id) : '';
  const publicDoc = sanitizePublicPyq(doc);
  // Additive field only; existing clients still receive the sanitized public document.
  return jsonResponse({ ...publicDoc, type: readDocumentType(doc.type), ...(seoSlug ? { seoSlug } : {}) }, 200);
}

function stableStringCompare(a, b) {
  const left = String(a);
  const right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

// The URL allocator groups persisted slug bases; SEO uniqueness is instead
// based on the currently displayed title, so two records with the same title
// still receive distinct social/document titles even if their historical bases
// differ after an edit.
function getSeoTitleVariant(index, currentItem) {
  const title = String(currentItem && currentItem.t || '').trim();
  if (!title) return 0;

  const matching = ((index && index.items) || [])
    .filter((item) => isPublicIndexItem(item) && String(item.t || '').trim() === title)
    .sort((a, b) => {
      const aTimestamp = Number(a.ts) > 0 ? Number(a.ts) : Number.MAX_SAFE_INTEGER;
      const bTimestamp = Number(b.ts) > 0 ? Number(b.ts) : Number.MAX_SAFE_INTEGER;
      return aTimestamp - bTimestamp || stableStringCompare(a.id, b.id);
    });
  const position = matching.findIndex((item) => item.id === currentItem.id);
  return position > 0 ? position + 1 : 0;
}

function slugFromPyqPath(path) {
  const match = path.match(/^\/pyq\/([^/]+)$/);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return '';
  }
}

async function handlePyqPage(path, ctx) {
  const slug = slugFromPyqPath(path);
  if (!isSafePyqSlug(slug)) {
    return renderPyqNotFoundPage();
  }

  // 1) Resolve the public slug from the compact KV search index.
  const index = await ensureFreshIndex(ctx);
  const indexItem = getItemBySlug(index, slug);
  if (!indexItem || !isValidDocId(indexItem.id)) {
    return renderPyqNotFoundPage();
  }

  // 2) Retrieve the individual document from its existing KV item cache.
  // Firestore is used only if that particular item genuinely is not cached.
  const document = await getPyqItem(indexItem.id);
  if (!document || !isPublicPyq(document)) {
    // A stale index can briefly reference a just-deleted or newly-private
    // document. Never render a fresh document that explicitly opts out of
    // public visibility, even before the scheduled index rebuild finishes.
    return renderPyqNotFoundPage();
  }

  const paper = createSeoPaper(indexItem, document, {
    seoVariant: getSeoTitleVariant(index, indexItem),
  });
  if (!paper.id || !paper.title) {
    return renderPyqNotFoundPage();
  }

  const related = getRelatedIndexItems(index, indexItem, 6);
  const template = await getPaperTemplate();
  const html = renderSeoPaperHtml(template, paper, slug, related);
  return htmlResponse(html, 200);
}

async function handleSitemap(request, ctx) {
  if (!shouldBypassCache(request)) {
    const edgeHit = await getFromEdgeCache(request);
    if (edgeHit) return edgeHit;
  }

  const index = await ensureFreshIndex(ctx);
  const xml = renderSitemapXml(index);
  const response = new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': SITEMAP_CACHE_CONTROL,
      'X-Cache': 'MISS',
      ...SECURITY_HEADERS,
    },
  });

  const pendingPut = scheduleEdgePut(ctx, request, response, {
    maxAge: SITEMAP_EDGE_TTL,
    sMaxAge: SITEMAP_EDGE_TTL,
    staleWhileRevalidate: null,
    cacheControl: SITEMAP_CACHE_CONTROL,
  });
  if (pendingPut) await pendingPut;
  return response;
}

// ─── Duplicate PDF SHA-256 Hash Index (`pyqs:hashes`) ───────────────
// Single consolidated KV JSON object mapping lowercase 64-char SHA-256 hex
// digests of raw (pre-watermark) uploaded PDFs -> `{ title, slug, id, status, updatedAt }`.
// Read with `{ type: 'json', cacheTtl: 600 }` (zero `KV.list()`, zero public KV writes).

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function normalizeSha256Hash(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SHA256_HEX_RE.test(clean) ? clean : '';
}

function sanitizeHashMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return { ...raw };
}

async function readPaperHashMap(cacheTtl = KV_READ_CACHE_TTL) {
  const cached = await getFromKV(KV_KEYS.PYQS_HASHES, { cacheTtl });
  return sanitizeHashMap(cached);
}

async function findExistingHashEntry(rawHash) {
  const hash = normalizeSha256Hash(rawHash);
  if (!hash) return null;
  const map = await singleFlight('kv:pyqs_hashes', () => readPaperHashMap(KV_READ_CACHE_TTL));
  const entry = Object.prototype.hasOwnProperty.call(map, hash) ? map[hash] : null;
  if (!entry) return null;
  if (typeof entry === 'string') {
    return { hash, title: entry, slug: '', id: '', status: 'approved' };
  }
  return {
    hash,
    title: String(entry.title || '').slice(0, 200),
    slug: String(entry.slug || '').slice(0, 200),
    id: String(entry.id || '').slice(0, 128),
    status: String(entry.status || 'approved').slice(0, 32),
  };
}

async function handleCheckHash(url) {
  const hash = normalizeSha256Hash(url.searchParams.get('hash'));
  if (!hash) {
    return jsonResponse(
      { error: 'A valid 64-character SHA-256 hex hash parameter is required.' },
      400,
      { 'Cache-Control': 'no-store' }
    );
  }

  const existing = await findExistingHashEntry(hash);
  if (existing) {
    return jsonResponse(
      {
        exists: true,
        hash: existing.hash,
        title: existing.title,
        slug: existing.slug,
        id: existing.id,
        status: existing.status,
      },
      409,
      { 'Cache-Control': 'no-store' }
    );
  }

  return jsonResponse(
    { exists: false, hash },
    200,
    { 'Cache-Control': 'no-store' }
  );
}

async function handleAdminUpsertHash(request) {
  const admin = await verifyFirebaseAdminToken(request);
  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const body = await parseJSONBody(request);
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Expected JSON body with hash metadata.' }, 400);
  }

  const hash = normalizeSha256Hash(body.hash || body.sha256 || body.fileSha256);
  if (!hash) {
    return jsonResponse({ error: 'A valid 64-character SHA-256 hex hash is required.' }, 400);
  }

  const title = String(body.title || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
  const slug = String(body.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 200);
  const id = String(body.id || '').trim().slice(0, 128);
  const status = body.status === 'pending' ? 'pending' : 'approved';

  const map = await readPaperHashMap(MIN_KV_CACHE_TTL);
  map[hash] = {
    title,
    slug,
    id,
    status,
    updatedAt: new Date().toISOString(),
  };

  await setKV(KV_KEYS.PYQS_HASHES, map, 0);

  return jsonResponse({
    status: 'ok',
    action: 'registered',
    hash,
    total: Object.keys(map).length,
  }, 200, { 'Cache-Control': 'no-store' });
}

async function handleAdminDeleteHash(request, url) {
  const admin = await verifyFirebaseAdminToken(request);
  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  let body = null;
  if ((request.headers.get('Content-Type') || '').toLowerCase().includes('application/json')) {
    body = await parseJSONBody(request);
  }

  const targetHash = normalizeSha256Hash(
    url.searchParams.get('hash')
    || (body && (body.hash || body.sha256 || body.fileSha256))
  );
  const targetId = String(url.searchParams.get('id') || (body && body.id) || '').trim().slice(0, 128);
  const targetSlug = String(url.searchParams.get('slug') || (body && body.slug) || '')
    .trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 200);

  if (!targetHash && !targetId && !targetSlug) {
    return jsonResponse({ error: 'Provide hash, id, or slug to remove from pyqs:hashes.' }, 400);
  }

  const map = await readPaperHashMap(MIN_KV_CACHE_TTL);
  let removed = 0;

  if (targetHash && Object.prototype.hasOwnProperty.call(map, targetHash)) {
    delete map[targetHash];
    removed += 1;
  }

  if (targetId || targetSlug) {
    for (const key of Object.keys(map)) {
      const entry = map[key];
      if (!entry || typeof entry !== 'object') continue;
      if ((targetId && entry.id === targetId) || (targetSlug && entry.slug === targetSlug)) {
        delete map[key];
        removed += 1;
      }
    }
  }

  if (removed > 0) {
    await setKV(KV_KEYS.PYQS_HASHES, map, 0);
  }

  return jsonResponse({
    status: 'ok',
    action: removed > 0 ? 'removed' : 'not_found',
    removed,
    total: Object.keys(map).length,
  }, 200, { 'Cache-Control': 'no-store' });
}

async function handleContributors() {
  const items = await singleFlight('kv:contributors', async () => {
    const cached = await getFromKV(KV_KEYS.CONTRIBUTORS);
    if (cached && Array.isArray(cached.items)) {
      const hasLegacySchema = cached.items.some(
        (item) => item && typeof item === 'object' && !Object.prototype.hasOwnProperty.call(item, 'course')
      );
      if (!hasLegacySchema) {
        console.log(`KV cache HIT for contributors: ${cached.items.length} items`);
        // Sanitize even cached records so raw emails/phones are never exposed
        // and `course` + `displayName` are always guaranteed.
        return cached.items.map(sanitizePublicContributor).filter(Boolean);
      }
      console.log('KV contributors cache uses legacy schema (missing course) — refreshing from Firestore');
    }

    console.log('KV cache MISS for contributors — fetching from Firestore');
    const docs = await getAllDocuments('contributors', {
      orderBy: [{ field: 'name', direction: 'ASCENDING' }],
      pageSize: 300,
    });

    const sanitized = docs.map(sanitizePublicContributor).filter(Boolean);
    // 24-hour TTL in one consolidated key (explicitly purged on admin writes).
    await setKV(KV_KEYS.CONTRIBUTORS, { items: sanitized, _cachedAt: Date.now() }, VERY_LONG_KV_TTL);
    return sanitized;
  });

  return jsonResponse(items, 200);
}

/**
 * GET /api/document-types — compile-time constant catalog.
 * Zero KV reads, zero KV writes, cached at Cloudflare's edge (`caches.default`).
 */
async function handleDocumentTypes() {
  const items = DOCUMENT_TYPES.map((value) => ({
    value,
    label: documentTypeLabel(value),
  }));
  return jsonResponse({ items }, 200);
}

/**
 * POST /api/pyqs/view — batched, in-memory view counter (0 KV writes on clicks).
 * Normal browsing buffers counts in isolate memory and only flushes once a paper
 * reaches `VIEW_FLUSH_THRESHOLD` (25 views), protecting the 1,000 KV writes/day limit.
 */
async function handlePyqBatchedView(request) {
  const body = await parseJSONBody(request);
  const id = body && typeof body.id === 'string' ? body.id.trim() : '';
  if (!isValidDocId(id)) {
    return jsonResponse({ error: 'Invalid document ID' }, 400);
  }
  const result = await recordBatchedView(id, { flushThreshold: VIEW_FLUSH_THRESHOLD });
  return jsonResponse({
    status: 'ok',
    id,
    buffered: result.buffered,
    flushed: result.flushed,
    kvWrites: 0,
  }, 202, { 'Cache-Control': 'no-store' });
}

/**
 * GET /api/admin/pending — admin-only consolidated pending-uploads index.
 * Serves all pending submissions from a single KV JSON array key (`pyq:pending:index`)
 * so admin dashboard loads cost 1 KV read instead of scanning dozens of keys.
 */
async function handleAdminPendingIndex(request) {
  const admin = await verifyFirebaseAdminToken(request);
  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const bypass = new URL(request.url).searchParams.get('refresh') === '1';
  const payload = await singleFlight('kv:pending_index', async () => {
    if (!bypass) {
      const cached = await getFromKV(KV_KEYS.PENDING_INDEX);
      if (cached && Array.isArray(cached.items)) {
        pendingIndexKnownWarm = true;
        return { items: cached.items, total: cached.items.length, cachedAt: cached._cachedAt || 0, source: 'kv' };
      }
    }

    const docs = await getAllDocuments('pendingUploads', { pageSize: 300 });
    const cachedAt = Date.now();
    await setKV(KV_KEYS.PENDING_INDEX, { items: docs, _cachedAt: cachedAt }, VERY_LONG_KV_TTL);
    pendingIndexKnownWarm = true;
    return { items: docs, total: docs.length, cachedAt, source: 'firestore' };
  });

  return jsonResponse(payload, 200, { 'Cache-Control': 'no-store' });
}

/**
 * POST /api/admin/cache/purge — admin-only explicit Cloudflare Edge Cache purge
 * (plus optional full KV invalidation) for immediate post-write freshness.
 */
async function handleAdminCachePurge(request) {
  const admin = await verifyFirebaseAdminToken(request);
  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const limit = await enforceDistributedRateLimit(getClientIP(request), 'invalidate');
  if (!limit.allowed) {
    return rateLimitedResponse(limit);
  }

  const body = (await parseJSONBody(request)) || {};
  const origin = new URL(request.url).origin;
  const paths = Array.isArray(body.paths) ? body.paths.filter((p) => typeof p === 'string').slice(0, 50) : [];
  const prefixes = Array.isArray(body.prefixes) ? body.prefixes.filter((p) => typeof p === 'string').slice(0, 20) : [];
  const purgeAll = body.all !== false && paths.length === 0 && prefixes.length === 0;

  if (purgeAll) {
    await invalidateAll(origin);
    pendingIndexKnownWarm = false;
    return jsonResponse({ status: 'ok', scope: 'all', message: 'Edge and KV caches invalidated' }, 200);
  }

  const purged = await purgeEdgeCache({ origin, paths, prefixes, all: false });
  if (paths.includes('/api/contributors')) {
    await deleteKV(KV_KEYS.CONTRIBUTORS);
  }
  if (paths.includes('/api/admin/pending')) {
    await deleteKV(KV_KEYS.PENDING_INDEX);
    pendingIndexKnownWarm = false;
  }
  return jsonResponse({ status: 'ok', scope: 'targeted', purged }, 200);
}

/**
 * POST /api/contributors/auto-register — Admin-only endpoint triggered strictly
 * when a pending PYQ submission is APPROVED.
 *
 * - Normalizes `email` (`.trim().toLowerCase()`) server-side only for
 *   deduplication and +10 points correlation; raw email is NEVER returned in
 *   public or response payloads.
 * - Preserves all existing / legacy contributor records untouched.
 * - If a contributor with the same normalized `email` already exists:
 *     * Does NOT create a duplicate entry.
 *     * If the existing record has an empty `course` and the approved
 *       submission carries a valid `course`, fills in the missing `course`
 *       only; otherwise leaves the existing record untouched.
 * - Invalidates only `KV_KEYS.CONTRIBUTORS` when a record is created or updated.
 */
async function handleAutoRegisterContributor(request) {
  const admin = await verifyFirebaseAdminToken(request);
  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const limit = await enforceDistributedRateLimit(getClientIP(request), 'contributorregister');
  if (!limit.allowed) {
    return rateLimitedResponse(limit);
  }

  const parsedBody = await parseJSONBody(request);
  if (!parsedBody) {
    return jsonResponse({ error: 'Invalid JSON body.' }, 400);
  }

  const checked = validateAutoRegisterContributorPayload(parsedBody);
  if (!checked.ok) {
    return jsonResponse({ error: checked.error }, checked.status || 400);
  }

  const { email, name, course, avatar, role, points, submissionId } = checked.value;
  const deterministicId = `contrib_${rewardAccountKey(email)}`;
  const nowIso = new Date().toISOString();

  // Helper to resolve an existing contributor document by normalized email
  // (checks exact query match first, then deterministic doc ID).
  async function findExistingByEmail() {
    try {
      const q = await runQuery('contributors', {
        where: [{ field: 'email', op: 'EQUAL', value: email }],
        limit: 1,
      });
      if (q && Array.isArray(q.documents) && q.documents.length > 0) {
        return q.documents[0];
      }
    } catch (err) {
      console.warn('Contributor email query fallback to doc lookup:', err && err.message);
    }
    const byId = await getDocument('contributors', deterministicId);
    if (byId) return byId;
    // Legacy case-insensitive fallback: only runs when approving a brand-new
    // contributor so manually inserted mixed-case emails are never duplicated.
    try {
      const all = await getAllDocuments('contributors', { pageSize: 300 });
      const legacyMatch = all.find((doc) => doc && doc.email && normalizeRewardEmail(doc.email) === email);
      if (legacyMatch) return legacyMatch;
    } catch (err) {
      console.warn('Contributor legacy case-insensitive check skipped:', err && err.message);
    }
    return null;
  }

  async function handleExisting(existing) {
    const existingParsed = parseContributorIdentity(existing.name || '', existing.course || '');
    const missingCourse = !existingParsed.course;

    if (missingCourse && course) {
      await updateDocumentFields('contributors', existing.id, {
        course,
        updatedAt: nowIso,
      });
      await deleteKV(KV_KEYS.CONTRIBUTORS);
      if (pendingIndexKnownWarm) {
        await deleteKV(KV_KEYS.PENDING_INDEX);
        pendingIndexKnownWarm = false;
      }
      await purgeEdgeCache({ origin: new URL(request.url).origin, paths: ['/api/contributors'] });
      const updatedPublic = sanitizePublicContributor({ ...existing, course });
      return jsonResponse({
        status: 'ok',
        action: 'updated_course',
        duplicate: true,
        courseFilled: true,
        contributor: updatedPublic,
        message: 'PYQ Approved (Contributor already exists — skipped duplicate)',
      }, 200);
    }

    const existingPublic = sanitizePublicContributor(existing);
    return jsonResponse({
      status: 'ok',
      action: 'skipped',
      duplicate: true,
      courseFilled: false,
      contributor: existingPublic,
      message: 'PYQ Approved (Contributor already exists — skipped duplicate)',
    }, 200);
  }

  const existing = await findExistingByEmail();
  if (existing) {
    return handleExisting(existing);
  }

  const newDoc = {
    name,
    email, // Private backend-only deduplication key (stripped by sanitizePublicContributor)
    course,
    avatar,
    role,
    contributions: 1,
    source: 'auto-approval',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  if (points !== undefined) {
    newDoc.points = points;
  }
  if (submissionId) {
    newDoc.lastSubmissionId = submissionId;
  }

  let created;
  try {
    created = await createDocument('contributors', newDoc, deterministicId);
  } catch (err) {
    // Handle concurrent approval race on the exact same normalized email.
    if (err && err.status === 409) {
      const raced = await getDocument('contributors', deterministicId);
      if (raced) {
        return handleExisting(raced);
      }
    }
    throw err;
  }

  await deleteKV(KV_KEYS.CONTRIBUTORS);
  if (pendingIndexKnownWarm) {
    await deleteKV(KV_KEYS.PENDING_INDEX);
    pendingIndexKnownWarm = false;
  }
  await purgeEdgeCache({ origin: new URL(request.url).origin, paths: ['/api/contributors'] });

  const publicContributor = sanitizePublicContributor(created || { id: deterministicId, ...newDoc });
  return jsonResponse({
    status: 'ok',
    action: 'added',
    duplicate: false,
    courseFilled: false,
    contributor: publicContributor,
    message: `PYQ Approved & Contributor added (${publicContributor.formattedName})`,
  }, 201);
}

async function handleCourses() {
  const cached = await getFromKV(KV_KEYS.COURSES);
  if (cached && cached.courses) {
    console.log('KV cache HIT for courses');
    return jsonResponse(cached.courses, 200);
  }

  const defaultCourses = [
    'B.A.', 'B.Com', 'B.Tech', 'B.Ed.', 'B.Tech (Hons.)',
    'B.V.A.', 'BPO', 'D.Pharm', 'MBA', 'MCA', 'M.Tech',
  ];

  // The built-in catalog is a compile-time constant, so rebuilding it is free.
  // Deliberately NO KV write here: caching a constant only spent one of the
  // daily PUTs and saved no work. A KV value seeded out-of-band (or by an
  // earlier deployment) is still honoured by the read above.
  return jsonResponse(defaultCourses, 200);
}

/**
 * GET /api/homepage — recent, trending, course counts, stats.
 *
 * IMPORTANT: this handler reads ONLY the search index. It does NOT
 * trigger a contributors Firestore collection read, so there is no
 * duplicate read in the same request when both `/api/homepage` and
 * `/api/contributors` are called.
 */
async function handleHomepage(ctx) {
  // Derived in <1 ms straight from the single consolidated SEARCH_INDEX key
  // and cached at the Cloudflare edge (`caches.default`, 30 min TTL).
  // Deliberately performs ZERO extra KV reads/writes (eliminates ~288 PUTs/day).
  const index = await ensureFreshIndex(ctx);
  if (!index || !index.items) {
    return jsonResponse({ recent: [], trending: [], courseCounts: [], stats: {} }, 200);
  }

  const recent = mapIndexItems(getRecentItems(index, 6));
  const trending = mapIndexItems(getTrendingItems(index, 6));
  const courseCounts = getCourseCounts(index);

  const homepageData = {
    recent,
    trending,
    courseCounts,
    stats: {
      totalPyqs: index.count || 0,
      totalCourses: courseCounts.length,
    },
    _cachedAt: index._cachedAt || Date.now(),
  };

  return jsonResponse(homepageData, 200);
}

async function handleStats(ctx) {
  // Derived in <1 ms straight from the single consolidated SEARCH_INDEX key
  // and cached at the Cloudflare edge (`caches.default`, 30 min TTL).
  // Deliberately performs ZERO extra KV reads/writes (eliminates ~144 PUTs/day).
  const index = await ensureFreshIndex(ctx);
  if (index && index.items) {
    const courseCounts = getCourseCounts(index);
    const stats = {
      totalPyqs: index.count || 0,
      totalCourses: courseCounts.length,
      _cachedAt: index._cachedAt || Date.now(),
    };
    return jsonResponse(stats, 200);
  }

  return jsonResponse({ totalPyqs: 0, totalCourses: 0 }, 200);
}

async function handleInvalidate(request) {
  const admin = await verifyFirebaseAdminToken(request);

  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  // KV-backed distributed ceiling, applied only after authorization: an
  // invalidation schedules a full search-index rebuild, so a leaked/replayed
  // admin token must not be able to trigger rebuilds in a tight loop.
  const limit = await enforceDistributedRateLimit(getClientIP(request), 'invalidate');
  if (!limit.allowed) {
    return rateLimitedResponse(limit);
  }

  await invalidateAll(new URL(request.url).origin);
  pendingIndexKnownWarm = false;

  return jsonResponse({
    status: 'ok',
    message: 'Cache invalidated'
  }, 200);
}

// ─── Admin push notifications (FCM topic → Android app) ─────────────
//
// The Android app subscribes every install to the single `all_users`
// topic; there is intentionally NO per-device token database on either
// branch. The Worker sends one HTTP v1 message to that topic after
// verifying a Firebase ID token with the admin claim.

/** Accidental-repeat guard: one successful send per admin per window. */
const NOTIFY_COOLDOWN_SECONDS = 30;

async function handleNotify(request) {
  const admin = await verifyFirebaseAdminToken(request);
  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  // Strong, KV-backed distributed ceiling for the one endpoint that can spam
  // every installed app. Applied after authorization so unauthenticated
  // traffic can never consume KV writes.
  const limit = await enforceDistributedRateLimit(getClientIP(request), 'notify');
  if (!limit.allowed) {
    return rateLimitedResponse(limit);
  }

  const body = await parseJSONBody(request);
  const validated = validateNotificationPayload(body);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, 400);
  }

  // Secondary guard against double-clicks / duplicate sends, independent of
  // the IP rate limiter (an admin token can be used from multiple admins).
  // KV being unavailable (quota exhausted) degrades this convenience guard
  // only: authorization and the ceiling above are still enforced.
  const cooldownKey = `notify:cooldown:${admin.sub || 'unknown'}`;
  if (typeof PYQ_CACHE !== 'undefined') {
    try {
      const waiting = await PYQ_CACHE.get(cooldownKey, 'text');
      if (waiting) {
        return jsonResponse({
          error: 'A notification was just sent from this admin account. Please wait a moment before sending another.',
          retryAfter: NOTIFY_COOLDOWN_SECONDS,
        }, 429, {
          'Retry-After': String(NOTIFY_COOLDOWN_SECONDS),
        });
      }
    } catch (err) {
      console.warn('Notify cooldown read failed (KV unavailable):', err.message);
    }
  }

  try {
    const result = await sendTopicNotification({
      title: validated.title,
      body: validated.body,
      path: validated.path,
    });

    if (typeof PYQ_CACHE !== 'undefined') {
      try {
        await PYQ_CACHE.put(cooldownKey, '1', { expirationTtl: NOTIFY_COOLDOWN_SECONDS });
      } catch (err) {
        // The message was already accepted by FCM; a failed cooldown write
        // only weakens the double-click guard, never the send itself.
        console.warn('Notify cooldown write failed (KV unavailable):', err.message);
      }
    }

    return jsonResponse({
      status: 'ok',
      sent: true,
      topic: NOTIFICATION_TOPIC,
      messageId: result.messageId,
      note: 'FCM accepted the notification for the all_users topic. FCM does not report subscriber counts, so if no Android install has the app yet, it will simply not reach any device.',
    }, 200);
  } catch (error) {
    console.error('Notification send failed:', error.message);
    if (error.status === 401 || error.status === 403) {
      return jsonResponse({
        error: 'Notification service credentials are not configured or are not authorized for this project.',
      }, 502);
    }
    return jsonResponse({
      error: 'Notification service is temporarily unavailable. No notification was sent.',
    }, 502);
  }
}

// ─── Email notifications (Resend — dsmnrupyq.lovie.me) ──────────────
//
// The frontend calls these AFTER the real operation has already succeeded in
// Firestore, fire-and-forget from the browser, so a failure here can never
// break a submission, an approval, or a rejection. The heavy lifting
// (validation, escaping, templates, sending) lives in email.js.

/**
 * POST /api/email/submission-received — public, strictly validated.
 * Body: { to, title, studentName?, course?, semester?, submissionId? }
 * Sends the student receipt + the ADMIN_EMAIL review alert.
 * Email failure is reported as 502 but never affects the submission itself.
 */
async function handleSubmissionReceivedEmail(request) {
  const body = await parseJSONBody(request);
  const validated = validateSubmissionReceivedPayload(body);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, 400);
  }

  const outcome = await sendSubmissionReceivedEmails(validated.value);

  if (!outcome.configured) {
    return jsonResponse({
      error: 'Email notifications are not configured (missing RESEND_API_KEY). The submission itself is unaffected.',
    }, 503);
  }

  if (!outcome.student.ok) {
    return jsonResponse({
      error: 'Email service is temporarily unavailable. The submission itself is unaffected.',
      sent: false,
    }, 502);
  }

  return jsonResponse({
    status: 'ok',
    sent: true,
    adminNotified: outcome.admin.ok === true,
  }, 200);
}

/**
 * POST /api/email/approved | /api/email/rejected — Firebase admin token
 * required (same rule as /api/invalidate and /api/notify).
 * Body: { to, title, studentName?, course?, semester?, submissionId?,
 *         reason? (rejected), pointsBalance? (approved) }
 */
async function handleReviewStatusEmail(request, kind) {
  const admin = await verifyFirebaseAdminToken(request);
  if (!admin) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  // Same post-auth KV-backed ceiling as the other admin POST routes; these
  // endpoints trigger real (billable) Resend sends.
  const endpoint = kind === 'approved' ? 'emailapproved' : 'emailrejected';
  const limit = await enforceDistributedRateLimit(getClientIP(request), endpoint);
  if (!limit.allowed) {
    return rateLimitedResponse(limit);
  }

  const body = await parseJSONBody(request);
  const validated = validateReviewEmailPayload(body, kind);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, 400);
  }

  const outcome = kind === 'approved'
    ? await sendApprovedEmail(validated.value)
    : await sendRejectedEmail(validated.value);

  if (!outcome.configured) {
    return jsonResponse({
      error: 'Email notifications are not configured (missing RESEND_API_KEY). The review action itself is unaffected.',
    }, 503);
  }

  if (!outcome.result.ok) {
    return jsonResponse({
      error: 'Email service is temporarily unavailable. The review action itself is unaffected.',
      sent: false,
    }, 502);
  }

  return jsonResponse({ status: 'ok', sent: true }, 200);
}

// ─── DPDP Act Data Principal Rights: Export & Erasure ──────────────

function stripInternalDocFields(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const copy = { ...doc };
  delete copy._firestoreName;
  return copy;
}

async function safeEqualQuery(collectionId, field, value, limit = 200) {
  if (!value) return [];
  try {
    const res = await runQuery(collectionId, {
      where: [{ field, op: 'EQUAL', value }],
      limit,
      tiebreakerField: null,
    });
    return (res.documents || []).map(stripInternalDocFields).filter(Boolean);
  } catch (err) {
    console.warn(`Query ${collectionId} by ${field} skipped:`, err.message);
    return [];
  }
}

function dedupeById(items) {
  const seen = new Map();
  for (const item of items) {
    if (item && item.id && !seen.has(item.id)) {
      seen.set(item.id, item);
    }
  }
  return Array.from(seen.values());
}

/**
 * GET /api/user/export — DPDP Act Section 11 (Right to access information about
 * personal data). Requires a verified Firebase ID token for the calling user.
 * Never cached (`Cache-Control: no-store`).
 */
async function handleUserExport(request) {
  const user = await verifyFirebaseUserToken(request);
  if (!user) {
    return jsonResponse({ error: 'Unauthorized. Sign in to export your data.' }, 401);
  }

  const limit = await enforceDistributedRateLimit(getClientIP(request), 'userexport');
  if (!limit.allowed) {
    return rateLimitedResponse(limit);
  }

  const uid = user.sub;
  const normalizedEmail = normalizeRewardEmail(user.email || '');
  const accountKey = rewardAccountKey(normalizedEmail);

  const [
    profileDoc,
    rewardAccountDoc,
    pointTransactions,
    uploadsByEmail,
    uploadsByUid,
    feedbackByUid,
    feedbackByEmail,
    commentsByUid,
  ] = await Promise.all([
    getDocument('users', uid).then(stripInternalDocFields).catch(() => null),
    accountKey ? getDocument('reward_accounts', accountKey).then(stripInternalDocFields).catch(() => null) : Promise.resolve(null),
    normalizedEmail ? safeEqualQuery('point_transactions', 'email', normalizedEmail) : Promise.resolve([]),
    normalizedEmail ? safeEqualQuery('pendingUploads', 'studentEmail', normalizedEmail) : Promise.resolve([]),
    safeEqualQuery('pendingUploads', 'userId', uid),
    safeEqualQuery('feedback', 'userId', uid),
    normalizedEmail ? safeEqualQuery('feedback', 'email', normalizedEmail) : Promise.resolve([]),
    safeEqualQuery('comments', 'userId', uid),
  ]);

  const payload = {
    schemaVersion: '1.0',
    exportedAt: new Date().toISOString(),
    legalBasis: 'Digital Personal Data Protection Act, 2023 (Section 11 — Right to Access Personal Data)',
    account: {
      uid,
      email: normalizedEmail || null,
      emailVerified: Boolean(user.email_verified),
    },
    profile: profileDoc,
    contributorRewards: {
      account: rewardAccountDoc,
      transactions: pointTransactions,
    },
    submissions: dedupeById([...uploadsByUid, ...uploadsByEmail]),
    feedbackAndRequests: dedupeById([...feedbackByUid, ...feedbackByEmail]),
    comments: commentsByUid,
  };

  return jsonResponse(payload, 200, {
    'Cache-Control': 'no-store, private',
    'Content-Disposition': 'attachment; filename="dsmnru-pyq-my-data.json"',
  });
}

/**
 * POST / DELETE /api/user/delete — DPDP Act Section 12 (Right to erasure of
 * personal data). Requires a verified Firebase ID token for the calling user.
 * Deletes user profile, reward account, ledger entries, and feedback records;
 * anonymizes personal identifiers on historical submissions and deletes user
 * comments; requests Firebase Authentication account deletion.
 */
async function handleUserDelete(request) {
  const user = await verifyFirebaseUserToken(request);
  if (!user) {
    return jsonResponse({ error: 'Unauthorized. Sign in to delete your account.' }, 401);
  }

  const limit = await enforceDistributedRateLimit(getClientIP(request), 'userdelete');
  if (!limit.allowed) {
    return rateLimitedResponse(limit);
  }

  const uid = user.sub;
  const normalizedEmail = normalizeRewardEmail(user.email || '');
  const accountKey = rewardAccountKey(normalizedEmail);

  const summary = {
    profileDeleted: false,
    rewardAccountDeleted: false,
    pointTransactionsDeleted: 0,
    submissionsAnonymized: 0,
    feedbackDeleted: 0,
    commentsDeleted: 0,
    authAccountDeleted: false,
  };

  // 1. Delete user profile document
  summary.profileDeleted = await deleteDocument('users', uid);

  // 2. Delete reward account + point ledger tied to normalized email
  if (accountKey) {
    summary.rewardAccountDeleted = await deleteDocument('reward_accounts', accountKey);
  }
  if (normalizedEmail) {
    const txs = await safeEqualQuery('point_transactions', 'email', normalizedEmail);
    for (const tx of txs) {
      if (await deleteDocument('point_transactions', tx.id)) {
        summary.pointTransactionsDeleted += 1;
      }
    }
  }

  // 3. Anonymize PII on pendingUploads (keeps public archive audit trail without personal data)
  const [uploadsByUid, uploadsByEmail] = await Promise.all([
    safeEqualQuery('pendingUploads', 'userId', uid),
    normalizedEmail ? safeEqualQuery('pendingUploads', 'studentEmail', normalizedEmail) : Promise.resolve([]),
  ]);
  for (const sub of dedupeById([...uploadsByUid, ...uploadsByEmail])) {
    if (sub.status === 'pending') {
      await deleteDocument('pendingUploads', sub.id);
    } else {
      await updateDocumentFields('pendingUploads', sub.id, {
        studentName: 'Deleted User',
        studentEmail: '',
        email: '',
        userId: '',
        erasedAt: new Date().toISOString(),
      });
    }
    summary.submissionsAnonymized += 1;
  }

  // 4. Delete feedback / requests tied to user
  const [fbByUid, fbByEmail] = await Promise.all([
    safeEqualQuery('feedback', 'userId', uid),
    normalizedEmail ? safeEqualQuery('feedback', 'email', normalizedEmail) : Promise.resolve([]),
  ]);
  for (const fb of dedupeById([...fbByUid, ...fbByEmail])) {
    if (await deleteDocument('feedback', fb.id)) {
      summary.feedbackDeleted += 1;
    }
  }

  // 5. Delete user comments
  const comments = await safeEqualQuery('comments', 'userId', uid);
  for (const c of comments) {
    if (await deleteDocument('comments', c.id)) {
      summary.commentsDeleted += 1;
    }
  }

  // 6. Attempt Firebase Auth account deletion via Identity Toolkit Admin API
  //    (client also calls `user.delete()` safely as a backup if needed).
  try {
    const authResult = await deleteFirebaseAuthUser(uid);
    summary.authAccountDeleted = Boolean(authResult.deleted);
  } catch (err) {
    console.warn('Firebase Auth server-side delete fallback needed:', err.message);
  }

  return jsonResponse({
    status: 'ok',
    erasedAt: new Date().toISOString(),
    message: 'Your personal data has been erased from the DSMNRU PYQ archive.',
    deleted: summary,
  }, 200, {
    'Cache-Control': 'no-store, private',
  });
}

// ─── Public Rate-Limited Upload Validation / Submission Route ──────

/**
 * POST /api/upload — Strictly rate-limited (10/min/IP) public upload endpoint.
 * Enforces allowed MIME types (`application/pdf`, `image/jpeg`, `image/png`,
 * `image/webp`), magic-byte content signature verification, `<= 10 MB` file
 * size limit, and affirmative DPDP / IT Rules consent flags.
 *
 * Accepts:
 *  - `multipart/form-data` containing `file` + metadata fields (`title`,
 *    `studentName`, `studentEmail`, `course?`, `semester?`, `privacyConsent`,
 *    `contentDeclaration`), OR
 *  - `application/json` with `{ fileName, mimeType, fileSize, ...metadata }`
 *    for pre-upload server verification / `pendingUploads` creation.
 */
async function handlePublicUpload(request) {
  const contentType = (request.headers.get('Content-Type') || '').toLowerCase();

  // Reject clearly oversized bodies early via Content-Length.
  const declaredLength = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_FILE_SIZE_BYTES + 256 * 1024) {
    return jsonResponse({ error: 'File exceeds the maximum allowed size of 10 MB.' }, 413);
  }

  if (contentType.includes('multipart/form-data')) {
    let formData;
    try {
      formData = await request.formData();
    } catch {
      return jsonResponse({ error: 'Invalid multipart form data.' }, 400);
    }

    const file = formData.get('file');
    if (!file || typeof file !== 'object' || typeof file.arrayBuffer !== 'function') {
      return jsonResponse({ error: 'A file field is required.' }, 400);
    }

    const headerBuffer = await file.slice(0, 16).arrayBuffer();
    const fileCheck = validateUploadFile({
      fileName: file.name || '',
      mimeType: file.type || '',
      size: file.size || 0,
      headerBytes: new Uint8Array(headerBuffer),
    });
    if (!fileCheck.ok) {
      return jsonResponse({ error: fileCheck.error }, fileCheck.status);
    }

    const metaCheck = validateUploadMetadata({
      title: formData.get('title'),
      studentName: formData.get('studentName') || formData.get('name'),
      studentEmail: formData.get('studentEmail') || formData.get('email'),
      course: formData.get('course'),
      semester: formData.get('semester'),
      privacyConsent: String(formData.get('privacyConsent')) === 'true',
      contentDeclaration: String(formData.get('contentDeclaration')) === 'true',
      consentVersion: formData.get('consentVersion') || '1.0',
    });
    if (!metaCheck.ok) {
      return jsonResponse({ error: metaCheck.error }, metaCheck.status);
    }

    const rawSha256 = normalizeSha256Hash(formData.get('sha256') || formData.get('fileSha256'));
    if (rawSha256) {
      const duplicate = await findExistingHashEntry(rawSha256);
      if (duplicate) {
        return jsonResponse({
          error: `This paper is already in the archive! (${duplicate.title || 'Existing paper'})`,
          exists: true,
          hash: duplicate.hash,
          title: duplicate.title,
          slug: duplicate.slug,
          status: duplicate.status,
        }, 409, { 'Cache-Control': 'no-store' });
      }
    }

    // Forward verified file to gofile.io
    const serverRes = await fetch('https://api.gofile.io/servers');
    if (!serverRes.ok) {
      return jsonResponse({ error: 'Upstream file storage temporarily unavailable.' }, 502);
    }
    const serverData = await serverRes.json().catch(() => null);
    const server = serverData && serverData.status === 'ok' && serverData.data && Array.isArray(serverData.data.servers)
      ? serverData.data.servers[0]
      : null;
    if (!server || !server.name || !/^[a-z0-9-]+$/i.test(server.name)) {
      return jsonResponse({ error: 'No upload storage server available.' }, 502);
    }

    const upstreamForm = new FormData();
    upstreamForm.append('file', file, fileCheck.value.fileName);
    const uploadRes = await fetch(`https://${server.name}.gofile.io/uploadFile`, {
      method: 'POST',
      body: upstreamForm,
    });
    if (!uploadRes.ok) {
      return jsonResponse({ error: 'File upload failed upstream.' }, 502);
    }
    const uploadJson = await uploadRes.json().catch(() => null);
    const downloadUrl = uploadJson && uploadJson.status === 'ok' && uploadJson.data && uploadJson.data.downloadPage;
    if (!downloadUrl || !/^https:\/\/(?:[a-z0-9-]+\.)*gofile\.io\/.+$/i.test(downloadUrl)) {
      return jsonResponse({ error: 'Invalid response from file storage host.' }, 502);
    }

    const nowIso = new Date().toISOString();
    const created = await createDocument('pendingUploads', {
      title: metaCheck.value.title,
      course: metaCheck.value.course,
      semester: metaCheck.value.semester,
      studentName: metaCheck.value.studentName,
      studentCourse: metaCheck.value.course || 'General',
      studentEmail: metaCheck.value.studentEmail,
      email: metaCheck.value.studentEmail,
      userId: '',
      fileName: fileCheck.value.fileName,
      mimeType: fileCheck.value.mimeType,
      fileSize: fileCheck.value.size,
      downloadUrl,
      ...(rawSha256 ? { sha256: rawSha256, fileSha256: rawSha256 } : {}),
      uploadedAt: nowIso,
      status: 'pending',
      privacyConsent: true,
      contentDeclaration: true,
      consentVersion: metaCheck.value.consentVersion,
      consentTimestamp: nowIso,
    });

    if (pendingIndexKnownWarm) {
      await deleteKV(KV_KEYS.PENDING_INDEX);
      pendingIndexKnownWarm = false;
    }

    return jsonResponse({
      status: 'ok',
      submissionId: created ? created.id : '',
      fileName: fileCheck.value.fileName,
      mimeType: fileCheck.value.mimeType,
      fileSize: fileCheck.value.size,
    }, 201, { 'Cache-Control': 'no-store' });
  }

  // JSON upload metadata validation / submission
  const body = await parseJSONBody(request);
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Expected multipart/form-data or application/json payload.' }, 400);
  }

  const fileCheck = validateUploadFile({
    fileName: body.fileName || '',
    mimeType: body.mimeType || body.fileType || '',
    size: body.fileSize !== undefined ? body.fileSize : body.size,
  });
  if (!fileCheck.ok) {
    return jsonResponse({ error: fileCheck.error }, fileCheck.status);
  }

  const metaCheck = validateUploadMetadata(body);
  if (!metaCheck.ok) {
    return jsonResponse({ error: metaCheck.error }, metaCheck.status);
  }

  const rawSha256 = normalizeSha256Hash(body.sha256 || body.fileSha256);
  if (rawSha256) {
    const duplicate = await findExistingHashEntry(rawSha256);
    if (duplicate) {
      return jsonResponse({
        error: `This paper is already in the archive! (${duplicate.title || 'Existing paper'})`,
        exists: true,
        hash: duplicate.hash,
        title: duplicate.title,
        slug: duplicate.slug,
        status: duplicate.status,
      }, 409, { 'Cache-Control': 'no-store' });
    }
  }

  if (!metaCheck.value.downloadUrl) {
    return jsonResponse({
      status: 'valid',
      file: fileCheck.value,
    }, 200, { 'Cache-Control': 'no-store' });
  }

  const nowIso = new Date().toISOString();
  const created = await createDocument('pendingUploads', {
    title: metaCheck.value.title,
    course: metaCheck.value.course,
    semester: metaCheck.value.semester,
    studentName: metaCheck.value.studentName,
    studentCourse: metaCheck.value.course || 'General',
    studentEmail: metaCheck.value.studentEmail,
    email: metaCheck.value.studentEmail,
    userId: '',
    fileName: fileCheck.value.fileName,
    mimeType: fileCheck.value.mimeType,
    fileSize: fileCheck.value.size,
    downloadUrl: metaCheck.value.downloadUrl,
    ...(rawSha256 ? { sha256: rawSha256, fileSha256: rawSha256 } : {}),
    uploadedAt: nowIso,
    status: 'pending',
    privacyConsent: true,
    contentDeclaration: true,
    consentVersion: metaCheck.value.consentVersion,
    consentTimestamp: nowIso,
  });

  return jsonResponse({
    status: 'ok',
    submissionId: created ? created.id : '',
    file: fileCheck.value,
  }, 201, { 'Cache-Control': 'no-store' });
}

// ─── Public Rate-Limited Report / PYQ Request / Takedown Route ─────

const REPORT_TYPE_LABELS = {
  broken_link: 'Broken Link Report',
  pyq_request: 'PYQ Request',
  copyright_takedown: 'Copyright Takedown Request',
  privacy_takedown: 'Privacy / Personal Data Takedown',
  prohibited_content: 'Prohibited Content / Leaked Exam Report',
  grievance: 'Grievance Redressal Request',
};

/**
 * POST /api/report — Strictly rate-limited (10/min/IP) public endpoint for
 * broken-link reports, PYQ requests, and IT Rules 2021 Copyright/Privacy
 * Takedown & Grievance submissions. Does NOT force login so rights holders
 * and affected individuals can submit takedown notices without friction.
 */
async function handlePublicReport(request) {
  const body = await parseJSONBody(request);
  const validated = validatePublicReportPayload(body);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, 400);
  }

  const optionalUser = await verifyFirebaseUserToken(request);
  const nowIso = new Date().toISOString();
  const v = validated.value;

  const docData = {
    type: v.type,
    status: 'new',
    createdAt: nowIso,
    email: v.email || (optionalUser && optionalUser.email ? normalizeRewardEmail(optionalUser.email) : null),
    userId: optionalUser ? optionalUser.sub : null,
    userEmail: optionalUser && optionalUser.email ? normalizeRewardEmail(optionalUser.email) : null,
    privacyConsent: true,
    consentVersion: v.consentVersion,
    consentTimestamp: nowIso,
  };

  if (v.type === 'pyq_request') {
    docData.course = v.course;
    docData.subject = v.subject;
    docData.semester = v.semester;
    docData.session = v.session;
  } else {
    docData.title = v.title;
    docData.course = v.course;
    docData.details = v.details;
    docData.complainantName = v.complainantName;
    docData.paperUrl = v.paperUrl;
    docData.priority = v.isTakedown ? 'high' : 'normal';
  }

  const created = await createDocument('feedback', docData);
  const referenceId = created && created.id ? `GRV-${created.id.slice(0, 8).toUpperCase()}` : `GRV-${Date.now().toString(36).toUpperCase()}`;

  let emailSent = false;
  if (v.isTakedown) {
    const emailOutcome = await sendGrievanceNotificationEmails({
      referenceId,
      type: v.type,
      typeLabel: REPORT_TYPE_LABELS[v.type] || 'Grievance / Takedown Request',
      title: v.title,
      course: v.course,
      details: v.details,
      complainantName: v.complainantName,
      paperUrl: v.paperUrl,
      email: docData.email,
    });
    emailSent = Boolean(emailOutcome.complainant && emailOutcome.complainant.ok);
  }

  return jsonResponse({
    status: 'ok',
    id: created ? created.id : '',
    referenceId,
    type: v.type,
    acknowledgementEmailSent: emailSent,
    sla: v.isTakedown
      ? 'Acknowledged within 24 hours; urgent privacy/copyright takedowns reviewed within 24–72 hours; resolved within 15 days.'
      : 'Thank you. Our team reviews reports and requests promptly.',
  }, 201, { 'Cache-Control': 'no-store' });
}

// ─── Helpers ─────────────────────────────────────────────────────

function mapIndexItems(items) {
  if (!items || !items.length) return [];
  return items.map((item) => ({
    id: item.id,
    title: item.t,
    type: readDocumentType(item.ty),
    course: item.c,
    semester: item.s,
    session: item.se,
    branch: item.b,
    subject: item.su,
    year: item.y,
    views: item.v,
    slug: item.sl || '',
  }));
}

function getCacheTTL(path) {
  if (path === '/api/contributors') return 600;
  if (path === '/api/courses') return 3600;
  if (path === '/api/homepage') return 120;
  if (path === '/api/stats') return 600;
  if (path.match(/^\/api\/pyqs\/search/)) return 60;
  if (path.match(/^\/api\/pyqs\//)) return 120;
  if (path === '/api/pyqs') return 120;
  return 60;
}

/**
 * 429 response shared by the tier-1 (isolate-local) and tier-2 (KV-backed
 * distributed) rate limiters. `no-store` comes from jsonResponse's 4xx rule so
 * a limiter verdict is never cached by a client or an intermediary.
 */
function rateLimitedResponse(rateCheck) {
  const retryAfter = Math.max(1, Math.ceil((rateCheck.reset - Date.now()) / 1000));
  return jsonResponse({
    error: 'Too many requests. Please slow down.',
    retryAfter,
  }, 429, {
    'Retry-After': String(retryAfter),
  });
}

function sitemapUnavailableResponse() {
  return new Response(
    '<?xml version="1.0" encoding="UTF-8"?><error>Temporarily unavailable</error>',
    {
      status: 503,
      headers: {
        'Content-Type': 'application/xml; charset=UTF-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, follow',
        ...SECURITY_HEADERS,
      },
    }
  );
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=UTF-8',
      'Cache-Control': status === 200 ? EDGE_CACHE_CONTROL : 'no-store',
      'X-Robots-Tag': 'index, follow',
      ...SECURITY_HEADERS,
    },
  });
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  const body = JSON.stringify(data);
  const headers = {
    'Content-Type': 'application/json',
    ...SECURITY_HEADERS,
    'Cache-Control': status >= 400 ? 'no-store' : 'public, s-maxage=60, max-age=60',
    ...extraHeaders,
  };

  return new Response(body, { status, headers });
}

// ─── Worker Entry Point ──────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    // Expose env bindings (KV namespace, secrets, vars) as globals so the
    // module code can reference them directly (PYQ_CACHE, FIREBASE_*, etc.)
    for (const [key, value] of Object.entries(env || {})) {
      if (!(key in globalThis)) {
        globalThis[key] = value;
      }
    }

    try {
      return await handleRequest(request, ctx);
    } catch (err) {
      console.error('Unhandled error:', err.message, err.stack);
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
  },
};
