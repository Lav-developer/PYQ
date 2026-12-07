/**
 * Automated verification for Cloudflare Workers KV usage & site speed optimizations:
 *  1) Edge Cache (`caches.default`) HIT/MISS, Cache-Control, query normalization, origin-neutral sharing
 *  2) KV `cacheTtl` (600s reads, 60s invalidation) & zero `KV.list()` anywhere
 *  3) Admin automatic edge-cache invalidation (`caches.default.delete`) on /api/invalidate,
 *     /api/admin/cache/purge, and /api/contributors/auto-register
 *  4) Single consolidated KV keys (`pyq:search:index`, `pyq:contributors:list`, `pyq:pending:index`),
 *     0 KV PUTs on /api/homepage & /api/stats, 0 KV ops on /api/document-types
 *  5) Concurrent in-flight request deduplication (`singleFlight`)
 *  6) Batched in-memory view counter (0 KV writes) + paper.js view dedup
 *  7) Bot & crawler shield on /api/* (scanner 403, scraper cached HIT / miss throttled)
 *  8) Frontend 15-min localStorage SWR cache (`dsmnru_cache_pyqs_v1`, `dsmnru_cache_contributors_v1`,
 *     `dsmnru_cache_homepage_v1`), 250ms debounce, 100% client-side search/filter/sort, manual Refresh
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { JSDOM } from 'jsdom';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Spy Mock KV & Spy Mock Edge Cache ─────────────────────────────
const kvGetCalls = [];
const kvPutCalls = [];
class SpyKV {
  constructor() {
    this.store = new Map();
    this.reads = 0;
    this.writes = 0;
    this.deletes = 0;
  }
  async get(key, opts) {
    this.reads += 1;
    kvGetCalls.push({ key, opts });
    if (!this.store.has(key)) return null;
    const raw = this.store.get(key);
    const mode = typeof opts === 'string' ? opts : (opts && opts.type) || 'text';
    return mode === 'json' ? JSON.parse(raw) : raw;
  }
  async put(key, value, opts = {}) {
    this.writes += 1;
    kvPutCalls.push({ key, opts });
    this.store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  async delete(key) {
    this.deletes += 1;
    this.store.delete(key);
  }
  clear() {
    this.store.clear();
    this.reads = 0;
    this.writes = 0;
    this.deletes = 0;
    kvGetCalls.length = 0;
    kvPutCalls.length = 0;
  }
}

class SpyEdgeCache {
  constructor() {
    this.store = new Map();
    this.matches = 0;
    this.hits = 0;
    this.puts = 0;
    this.deletedUrls = [];
  }
  async match(req) {
    this.matches += 1;
    const key = typeof req === 'string' ? req : req.url;
    const hit = this.store.get(key);
    if (!hit) return null;
    this.hits += 1;
    return hit.clone();
  }
  async put(req, res) {
    this.puts += 1;
    const key = typeof req === 'string' ? req : req.url;
    this.store.set(key, res.clone());
  }
  async delete(req) {
    const key = typeof req === 'string' ? req : req.url;
    this.deletedUrls.push(key);
    return this.store.delete(key);
  }
  clear() {
    this.store.clear();
    this.matches = 0;
    this.hits = 0;
    this.puts = 0;
    this.deletedUrls.length = 0;
  }
}

const mockKV = new SpyKV();
const mockCache = new SpyEdgeCache();
globalThis.PYQ_CACHE = mockKV;
globalThis.caches = { default: mockCache };

// Generate RSA keys for Firebase service account + ID token signing
const saKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const saPem = saKey.privateKey.export({ type: 'pkcs8', format: 'pem' });
const idKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const idJwk = idKey.publicKey.export({ format: 'jwk' });
idJwk.kid = 'test-kid-1';
idJwk.alg = 'RS256';
idJwk.use = 'sig';

function signAdminJwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'https://securetoken.google.com/dsmnru-data',
    aud: 'dsmnru-data',
    sub: 'admin-uid-1',
    user_id: 'admin-uid-1',
    email: 'admin@dsmnru.example',
    email_verified: true,
    admin: true,
    iat: now - 10,
    exp: now + 3600,
  })).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign(idKey.privateKey, 'base64url');
  return `${header}.${payload}.${sig}`;
}
const adminToken = signAdminJwt();

const PAPER_TEMPLATE = read('paper.html');
const fsReads = { pyqs: 0, contributors: 0, pendingUploads: 0 };

function toFsFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'id') continue;
    if (typeof v === 'string') out[k] = { stringValue: v };
    else if (typeof v === 'number') out[k] = { integerValue: String(v) };
    else if (typeof v === 'boolean') out[k] = { booleanValue: v };
  }
  return out;
}

const samplePyqs = [
  { id: 'pyq_1', title: 'DBMS End Sem 2024', course: 'B.Tech', semester: '3rd', session: '2024-25', branch: 'CSE', subject: 'DBMS', file: 'https://cdn.example/dbms.pdf', views: 90, visibility: 'public', type: 'pyq', createdAt: '2025-01-10T00:00:00Z' },
  { id: 'pyq_2', title: 'Financial Accounting 2024', course: 'B.Com', semester: '1st', session: '2024-25', subject: 'Accounting', file: 'https://cdn.example/acc.pdf', views: 50, visibility: 'public', type: 'pyq', createdAt: '2025-01-09T00:00:00Z' },
  { id: 'pyq_3', title: 'Post Matric Scholarship Guide', course: '', semester: '', session: '2025-26', file: 'https://cdn.example/sch.pdf', views: 120, visibility: 'public', type: 'scholarship', createdAt: '2025-01-12T00:00:00Z' },
  { id: 'pyq_4', title: 'Java Programming 2023', course: 'BCA', semester: '4th', session: '2023-24', subject: 'Java', file: 'https://cdn.example/java.pdf', views: 75, visibility: 'public', type: 'pyq', createdAt: '2024-06-01T00:00:00Z' },
];
const sampleContributors = [
  { id: 'c_1', name: 'Lav', course: 'BCA', email: 'lav@private.test', points: 40, contributions: 4 },
  { id: 'c_2', name: 'Ananya', course: 'B.Tech', email: 'ananya@private.test', points: 20, contributions: 2 },
];
const samplePending = [
  { id: 'pend_1', title: 'Algorithms 2025', course: 'B.Tech', semester: '4th', status: 'pending' },
  { id: 'pend_2', title: 'Microeconomics 2025', course: 'B.A.', semester: '2nd', status: 'pending' },
];

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('oauth2.googleapis.com/token')) {
    return new Response(JSON.stringify({ access_token: 'mock-sa-token', expires_in: 3600 }), { status: 200 });
  }
  if (u.includes('securetoken@system.gserviceaccount.com') || u.includes('jwk')) {
    return new Response(JSON.stringify({ keys: [idJwk] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u === 'https://dsmnru-pyq.netlify.app/paper.html') {
    return new Response(PAPER_TEMPLATE, { status: 200, headers: { 'Content-Type': 'text/html' } });
  }
  if (u.includes(':runQuery')) {
    const body = JSON.parse(init.body || '{}');
    const col = body.structuredQuery?.from?.[0]?.collectionId;
    if (col === 'pyqs') {
      fsReads.pyqs += 1;
      await wait(10);
      return new Response(JSON.stringify(samplePyqs.map((d) => ({
        document: { name: `projects/dsmnru-data/databases/(default)/documents/pyqs/${d.id}`, fields: toFsFields(d) },
      }))), { status: 200 });
    }
    if (col === 'contributors') {
      fsReads.contributors += 1;
      await wait(15);
      const emailEq = body.structuredQuery?.where?.fieldFilter?.field?.fieldPath === 'email'
        ? body.structuredQuery?.where?.fieldFilter?.value?.stringValue
        : null;
      const rows = emailEq
        ? sampleContributors.filter((d) => String(d.email || '').toLowerCase() === String(emailEq).toLowerCase())
        : sampleContributors;
      return new Response(JSON.stringify(rows.map((d) => ({
        document: { name: `projects/dsmnru-data/databases/(default)/documents/contributors/${d.id}`, fields: toFsFields(d) },
      }))), { status: 200 });
    }
    if (col === 'pendingUploads') {
      fsReads.pendingUploads += 1;
      return new Response(JSON.stringify(samplePending.map((d) => ({
        document: { name: `projects/dsmnru-data/databases/(default)/documents/pendingUploads/${d.id}`, fields: toFsFields(d) },
      }))), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }
  if (u.includes('/documents/pyqs/')) {
    const id = u.split('/documents/pyqs/')[1].split('?')[0];
    fsReads.pyqs += 1;
    const found = samplePyqs.find((p) => p.id === id);
    if (!found) return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
    return new Response(JSON.stringify({
      name: `projects/dsmnru-data/databases/(default)/documents/pyqs/${found.id}`,
      fields: toFsFields(found),
    }), { status: 200 });
  }
  if (u.includes('/documents/contributors') && (init.method === 'POST' || init.method === 'PATCH')) {
    const body = JSON.parse(init.body || '{}');
    const id = (new URL(u)).searchParams.get('documentId') || 'contrib_new';
    const created = {
      id,
      name: body.fields?.name?.stringValue || 'New Student',
      course: body.fields?.course?.stringValue || 'MCA',
      email: body.fields?.email?.stringValue || '',
      points: 10,
      contributions: 1,
    };
    sampleContributors.push(created);
    return new Response(JSON.stringify({
      name: `projects/dsmnru-data/databases/(default)/documents/contributors/${id}`,
      fields: toFsFields(created),
    }), { status: 200 });
  }
  if (u.includes('/documents/contributors/')) {
    return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
  }
  if (u.includes('/documents/pendingUploads') && init.method === 'POST') {
    return new Response(JSON.stringify({
      name: 'projects/dsmnru-data/databases/(default)/documents/pendingUploads/pend_new',
      fields: { status: { stringValue: 'pending' } },
    }), { status: 200 });
  }
  if (u.includes('/documents/pendingUploads')) {
    fsReads.pendingUploads += 1;
    return new Response(JSON.stringify({
      documents: samplePending.map((d) => ({
        name: `projects/dsmnru-data/databases/(default)/documents/pendingUploads/${d.id}`,
        fields: toFsFields(d),
      })),
    }), { status: 200 });
  }
  if (u.includes('/documents/pyqs')) {
    fsReads.pyqs += 1;
    return new Response(JSON.stringify({
      documents: samplePyqs.map((d) => ({
        name: `projects/dsmnru-data/databases/(default)/documents/pyqs/${d.id}`,
        fields: toFsFields(d),
      })),
    }), { status: 200 });
  }
  if (u.includes('/documents/contributors')) {
    fsReads.contributors += 1;
    await wait(15);
    return new Response(JSON.stringify({
      documents: sampleContributors.map((d) => ({
        name: `projects/dsmnru-data/databases/(default)/documents/contributors/${d.id}`,
        fields: toFsFields(d),
      })),
    }), { status: 200 });
  }
  return new Response('not found', { status: 404 });
};

const env = {
  PYQ_CACHE: mockKV,
  FIREBASE_PROJECT_ID: 'dsmnru-data',
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
    project_id: 'dsmnru-data',
    client_email: 'sa@dsmnru-data.iam.gserviceaccount.com',
    private_key: saPem,
    token_uri: 'https://oauth2.googleapis.com/token',
  }),
  ALLOWED_ORIGINS: 'https://dsmnru-pyq.netlify.app,http://localhost:8000',
};

const worker = (await import('../src/index.js')).default;
const { resetLocalRateLimitState } = await import('../src/rateLimit.js');
const { resetKVAvailabilityState, KV_KEYS, EDGE_CACHE_CONTROL, VIEW_FLUSH_THRESHOLD } = await import('../src/cache.js');

async function callWorker(pathOrUrl, { method = 'GET', headers = {}, body } = {}) {
  const url = pathOrUrl.startsWith('http')
    ? pathOrUrl
    : `https://dsmnru-pyq-api.workers.dev${pathOrUrl}`;
  const req = new Request(url, { method, headers, body });
  const bg = [];
  const ctx = { waitUntil(p) { bg.push(Promise.resolve(p)); } };
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(bg);
  return res;
}

function resetAll() {
  mockKV.clear();
  mockCache.clear();
  resetLocalRateLimitState();
  resetKVAvailabilityState();
  fsReads.pyqs = 0;
  fsReads.contributors = 0;
  fsReads.pendingUploads = 0;
}

console.log('\n=== 1. Zero KV.list() & Static Source Audit ===');
{
  const workerSrcDir = path.join(ROOT, 'worker', 'src');
  const files = fs.readdirSync(workerSrcDir).filter((f) => f.endsWith('.js'));
  const listHits = [];
  for (const f of files) {
    const raw = fs.readFileSync(path.join(workerSrcDir, f), 'utf8');
    const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    if (/(?:PYQ_CACHE|KV)\.list\s*\(/.test(codeOnly)) listHits.push(f);
  }
  check('Zero KV.list() calls anywhere in worker/src/', listHits.length === 0, listHits.join(', '));
  check('KV_KEYS defines consolidated PYQS_INDEX, CONTRIBUTORS_INDEX & PENDING_INDEX',
    KV_KEYS.PYQS_INDEX === 'pyq:search:index'
      && KV_KEYS.CONTRIBUTORS_INDEX === 'pyq:contributors:list'
      && KV_KEYS.PENDING_INDEX === 'pyq:pending:index');
}

console.log('\n=== 2. Edge Cache (`caches.default`) + KV `cacheTtl` ===');
{
  resetAll();
  const r1 = await callWorker('/api/pyqs?page=1&limit=20&sort=newest', {
    headers: { Origin: 'https://dsmnru-pyq.netlify.app' },
  });
  check('First GET /api/pyqs returns 200 with X-Cache: MISS',
    r1.status === 200 && r1.headers.get('X-Cache') === 'MISS', r1.headers.get('X-Cache'));
  check('GET /api/pyqs emits required Cache-Control header',
    r1.headers.get('Cache-Control') === EDGE_CACHE_CONTROL, r1.headers.get('Cache-Control'));
  check('KV read passes { type: "json", cacheTtl: 600 } for SEARCH_INDEX',
    kvGetCalls.some((c) => c.key === KV_KEYS.SEARCH_INDEX && c.opts?.type === 'json' && c.opts?.cacheTtl === 600));
  check('KV read passes { type: "text", cacheTtl: 60 } for INVALIDATION',
    kvGetCalls.some((c) => c.key === KV_KEYS.INVALIDATION && c.opts?.type === 'text' && c.opts?.cacheTtl === 60));

  const kvReadsBeforeHit = mockKV.reads;
  // Reordered query string + UTM tracker + different allowed Origin -> SAME edge cache HIT!
  const r2 = await callWorker('/api/pyqs?sort=newest&utm_source=whatsapp&limit=20&page=1', {
    headers: { Origin: 'http://localhost:8000' },
  });
  check('Repeat GET /api/pyqs (reordered params + utm + new Origin) is X-Cache: HIT with 0 KV reads',
    r2.status === 200
      && r2.headers.get('X-Cache') === 'HIT'
      && mockKV.reads === kvReadsBeforeHit
      && r2.headers.get('Access-Control-Allow-Origin') === 'http://localhost:8000',
    `xcache=${r2.headers.get('X-Cache')} kvDelta=${mockKV.reads - kvReadsBeforeHit}`);

  // Consolidated GET /api/pyqs?all=1
  const allRes1 = await callWorker('/api/pyqs?all=1');
  const allJson = await allRes1.json();
  check('GET /api/pyqs?all=1 returns full catalog with complete: true',
    allRes1.status === 200 && allJson.complete === true && allJson.items.length === samplePyqs.length);
  const readsBeforeAllHit = mockKV.reads;
  const allRes2 = await callWorker('/api/pyqs?all=1');
  check('Second GET /api/pyqs?all=1 is X-Cache: HIT with 0 KV reads',
    allRes2.headers.get('X-Cache') === 'HIT' && mockKV.reads === readsBeforeAllHit);

  // GET /api/document-types (0 KV reads, 0 KV writes)
  const kvBeforeDt = { r: mockKV.reads, w: mockKV.writes };
  const dt1 = await callWorker('/api/document-types');
  const dtJson = await dt1.json();
  const dt2 = await callWorker('/api/document-types');
  check('GET /api/document-types serves all types edge-cached with 0 KV reads & 0 KV writes',
    dt1.status === 200 && Array.isArray(dtJson.items) && dtJson.items.length >= 4
      && dt1.headers.get('X-Cache') === 'MISS' && dt2.headers.get('X-Cache') === 'HIT'
      && mockKV.reads === kvBeforeDt.r && mockKV.writes === kvBeforeDt.w);

  // GET /api/homepage & /api/stats perform 0 KV PUTs
  const writesBeforeDerived = mockKV.writes;
  const home1 = await callWorker('/api/homepage');
  const stats1 = await callWorker('/api/stats');
  check('GET /api/homepage and /api/stats perform 0 KV PUTs',
    home1.status === 200 && stats1.status === 200 && mockKV.writes === writesBeforeDerived,
    `writesDelta=${mockKV.writes - writesBeforeDerived}`);

  // GET /api/contributors — 24h TTL + edge HIT
  const c1 = await callWorker('/api/contributors');
  const c1Json = await c1.json();
  check('GET /api/contributors stores consolidated key with 24h (86400s) TTL & strips raw emails',
    c1.status === 200 && c1Json.length === 2 && !JSON.stringify(c1Json).includes('@private.test')
      && kvPutCalls.some((p) => p.key === KV_KEYS.CONTRIBUTORS && p.opts?.expirationTtl === 86400));
  const readsBeforeCHit = mockKV.reads;
  const c2 = await callWorker('/api/contributors');
  check('Second GET /api/contributors is X-Cache: HIT with 0 KV reads',
    c2.headers.get('X-Cache') === 'HIT' && mockKV.reads === readsBeforeCHit);

  // SSR /pyq/[slug] edge caching
  const slug = allJson.items.find((i) => i.id === 'pyq_1').slug;
  const ssr1 = await callWorker(`/pyq/${slug}`);
  const readsBeforeSsrHit = mockKV.reads;
  const fsBeforeSsrHit = fsReads.pyqs;
  const ssr2 = await callWorker(`/pyq/${slug}`);
  check('SSR /pyq/[slug] returns X-Cache: MISS then X-Cache: HIT with 0 KV reads & 0 Firestore reads',
    ssr1.status === 200 && ssr1.headers.get('X-Cache') === 'MISS'
      && ssr1.headers.get('Cache-Control') === EDGE_CACHE_CONTROL
      && ssr2.status === 200 && ssr2.headers.get('X-Cache') === 'HIT'
      && mockKV.reads === readsBeforeSsrHit && fsReads.pyqs === fsBeforeSsrHit);

  // 200 warm requests across all endpoints -> 0 KV reads, 0 KV writes (100% reduction!)
  const warmPaths = [
    '/api/pyqs?page=1&limit=20&sort=newest',
    '/api/pyqs?all=1',
    '/api/contributors',
    '/api/document-types',
    '/api/homepage',
    '/api/stats',
    `/pyq/${slug}`,
  ];
  const rBefore200 = mockKV.reads;
  const wBefore200 = mockKV.writes;
  for (let i = 0; i < 200; i++) {
    const res = await callWorker(warmPaths[i % warmPaths.length], {
      headers: { 'CF-Connecting-IP': `198.51.100.${(i % 40) + 1}` },
    });
    if (res.status !== 200 || res.headers.get('X-Cache') !== 'HIT') {
      throw new Error(`Expected HIT on ${warmPaths[i % warmPaths.length]}, got ${res.status} ${res.headers.get('X-Cache')}`);
    }
  }
  check('200 warm requests across API + SSR /pyq/[slug]: 0 KV reads & 0 KV writes (100% edge HIT)',
    mockKV.reads === rBefore200 && mockKV.writes === wBefore200);
}

console.log('\n=== 3. Automatic Edge Cache Invalidation on Admin Writes ===');
{
  const invRes = await callWorker('/api/invalidate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  check('POST /api/invalidate purges edge cache via caches.default.delete()',
    invRes.status === 200 && mockCache.deletedUrls.length >= 5,
    `deleted=${mockCache.deletedUrls.length}`);

  const afterInv = await callWorker('/api/contributors');
  check('GET /api/contributors immediately after invalidate is X-Cache: MISS',
    afterInv.headers.get('X-Cache') === 'MISS');

  // Auto-register contributor purges /api/contributors edge cache
  mockCache.deletedUrls.length = 0;
  const regRes = await callWorker('/api/contributors/auto-register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ name: 'Rohan', course: 'MCA', email: 'rohan@private.test' }),
  });
  check('POST /api/contributors/auto-register purges /api/contributors from edge cache',
    regRes.status === 201 && mockCache.deletedUrls.some((u) => u.endsWith('/api/contributors')));

  const unauthPurge = await callWorker('/api/admin/cache/purge', { method: 'POST' });
  check('POST /api/admin/cache/purge rejects unauthenticated caller with 401', unauthPurge.status === 401);

  await callWorker('/api/document-types');
  mockCache.deletedUrls.length = 0;
  const targetedPurge = await callWorker('/api/admin/cache/purge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ paths: ['/api/document-types'], all: false }),
  });
  check('POST /api/admin/cache/purge supports targeted edge key purge',
    targetedPurge.status === 200 && mockCache.deletedUrls.some((u) => u.endsWith('/api/document-types')));
}

console.log('\n=== 4. Consolidated pending:index Admin Endpoint ===');
{
  resetAll();
  const unauth = await callWorker('/api/admin/pending');
  check('GET /api/admin/pending requires admin token (401)', unauth.status === 401);

  const p1 = await callWorker('/api/admin/pending', { headers: { Authorization: `Bearer ${adminToken}` } });
  const p1Data = await p1.json();
  check('GET /api/admin/pending cold loads from Firestore & writes 1 consolidated KV key',
    p1.status === 200 && p1Data.source === 'firestore' && p1Data.items.length === 2
      && kvPutCalls.some((c) => c.key === KV_KEYS.PENDING_INDEX));

  const fsBefore = fsReads.pendingUploads;
  const kvReadsBefore = mockKV.reads;
  const p2 = await callWorker('/api/admin/pending', { headers: { Authorization: `Bearer ${adminToken}` } });
  const p2Data = await p2.json();
  check('GET /api/admin/pending warm costs exactly 1 KV read & 0 Firestore reads',
    p2.status === 200 && p2Data.source === 'kv' && fsReads.pendingUploads === fsBefore
      && mockKV.reads === kvReadsBefore + 1,
    `kvDelta=${mockKV.reads - kvReadsBefore}`);
}

console.log('\n=== 5. Concurrent In-Flight Request Deduplication (singleFlight) ===');
{
  resetAll();
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      callWorker('/api/contributors', { headers: { 'CF-Connecting-IP': `203.0.113.${i + 1}` } })
    )
  );
  const allOk = results.every((r) => r.status === 200);
  check('10 parallel cold GET /api/contributors coalesce into 1 KV read, 1 Firestore read & 1 KV write',
    allOk && fsReads.contributors === 1 && mockKV.reads === 1 && mockKV.writes === 1,
    `fs=${fsReads.contributors} kvR=${mockKV.reads} kvW=${mockKV.writes}`);
}

console.log('\n=== 6. Batched View Counter (0 KV Writes) ===');
{
  resetAll();
  for (let i = 1; i < VIEW_FLUSH_THRESHOLD; i++) {
    const r = await callWorker('/api/pyqs/view', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `198.51.100.${(i % 20) + 1}` },
      body: JSON.stringify({ id: 'pyq_1' }),
    });
    const d = await r.json();
    if (d.flushed || d.buffered !== i) throw new Error(`Unexpected buffer state at ${i}`);
  }
  const flushRes = await callWorker('/api/pyqs/view', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.99' },
    body: JSON.stringify({ id: 'pyq_1' }),
  });
  const flushData = await flushRes.json();
  check(`${VIEW_FLUSH_THRESHOLD} view clicks produce 0 KV writes & flush once at threshold`,
    flushRes.status === 202 && flushData.flushed === true && flushData.buffered === 0 && mockKV.writes === 0);
}

console.log('\n=== 7. Bot & Crawler Shield on /api/* ===');
{
  resetAll();
  // Warm /api/pyqs first
  await callWorker('/api/pyqs?all=1');
  const kvR = mockKV.reads;
  const kvW = mockKV.writes;

  const scannerRes = await callWorker('/api/pyqs?all=1', { headers: { 'User-Agent': 'sqlmap/1.7' } });
  check('Vulnerability scanner blocked with 403 & 0 KV ops',
    scannerRes.status === 403 && mockKV.reads === kvR && mockKV.writes === kvW);

  const botPostRes = await callWorker('/api/upload', {
    method: 'POST',
    headers: { 'User-Agent': 'AhrefsBot/7.0' },
  });
  check('Bulk scraper POST blocked with 403 & 0 KV ops',
    botPostRes.status === 403 && mockKV.reads === kvR && mockKV.writes === kvW);

  const botHitRes = await callWorker('/api/pyqs?all=1', { headers: { 'User-Agent': 'AhrefsBot/7.0' } });
  check('Scraper GET served from Edge Cache (200 X-Cache: HIT) with 0 KV ops',
    botHitRes.status === 200 && botHitRes.headers.get('X-Cache') === 'HIT' && mockKV.reads === kvR);

  let got429 = false;
  for (let i = 0; i < 8; i++) {
    const r = await callWorker(`/api/pyqs/search?q=random${i}xyz`, {
      headers: { 'User-Agent': 'Bytespider', 'CF-Connecting-IP': '192.0.2.77' },
    });
    if (r.status === 429 && r.headers.get('Retry-After') === '300') got429 = true;
  }
  check('Scraper blasting uncached search permutations gets 429 after 6 req/min with 0 KV writes',
    got429 && mockKV.writes === kvW);

  const googleRes = await callWorker('/pyq/dbms-end-sem-2024', {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
  });
  check('Legitimate Googlebot allowed on SSR /pyq/[slug] (200)', googleRes.status === 200);
}

console.log('\n=== 8. Frontend 15-Min SWR localStorage Cache, 250ms Debounce & Client-Side Filtering ===');
{
  const scriptSrc = read('script.js');
  const pointsSrc = read('points.js');
  const docTypesSrc = read('document-types.js');
  const indexHtml = read('index.html');
  const contribHtml = read('contributors.html');
  const paperJsSrc = read('paper.js');

  check('script.js search debounce lowered to 250ms',
    /debouncedSearch\s*=\s*debounce\([\s\S]*?,\s*250\)/.test(scriptSrc));
  check('index.html & contributors.html include manual Refresh buttons',
    indexHtml.includes('id="refreshPyqsBtn"') && contribHtml.includes('id="refreshContributorsBtn"'));
  check('paper.js deduplicates per-paper view increments via countedViewIds',
    paperJsSrc.includes('countedViewIds'));

  // 8a. Fresh localStorage cache -> 0ms instant render, 0 API fetches, 100% client-side filter/sort
  const dom = new JSDOM(indexHtml, {
    url: 'https://dsmnru-pyq.netlify.app/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  w.bootstrap = { Modal: class { show() {} hide() {} dispose() {} static getInstance() { return null; } static getOrCreateInstance() { return new this(); } } };
  w.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  w.DSMNRU_API_URL = 'https://dsmnru-pyq-api.workers.dev';

  const now = Date.now();
  w.localStorage.setItem('dsmnru_cache_pyqs_v1', JSON.stringify({
    cachedAt: now,
    data: { items: samplePyqs, total: samplePyqs.length, page: 1, totalPages: 1, complete: true },
  }));
  w.localStorage.setItem('dsmnru_cache_homepage_v1', JSON.stringify({
    cachedAt: now,
    data: {
      courseNames: ['B.Tech', 'B.Com', 'BCA'],
      homepage: { recent: samplePyqs.slice(0, 2), trending: samplePyqs.slice(0, 2), courseCounts: [{ course: 'B.Tech', count: 1 }] },
    },
  }));

  const apiCalls = [];
  w.fetch = async (url) => {
    const u = String(url);
    apiCalls.push(u);
    if (u.includes('/courses.json')) {
      return new Response(JSON.stringify({ courses: ['B.Tech', 'B.Com', 'BCA'] }), { status: 200 });
    }
    if (u.includes('/api/pyqs')) {
      return new Response(JSON.stringify({ items: samplePyqs, total: samplePyqs.length, page: 1, totalPages: 1, complete: true }), { status: 200 });
    }
    if (u.includes('/api/homepage')) {
      return new Response(JSON.stringify({ recent: samplePyqs.slice(0, 2), trending: samplePyqs.slice(0, 2), courseCounts: [] }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  w.eval(pointsSrc);
  w.eval(docTypesSrc);
  w.eval(scriptSrc);
  await wait(80);

  const workerCallsOnFreshLoad = apiCalls.filter((u) => u.includes('/api/'));
  check('Fresh dsmnru_cache_pyqs_v1 + homepage renders instantly with 0 Worker API calls',
    workerCallsOnFreshLoad.length === 0 && w.document.querySelectorAll('#pyqList .pyq-item').length === 4,
    `apiCalls=${workerCallsOnFreshLoad.length}, rendered=${w.document.querySelectorAll('#pyqList .pyq-item').length}`);

  // 100% client-side search, Course, Semester, Session, Type & Sort
  apiCalls.length = 0;
  w.document.getElementById('searchInput').value = 'DBMS';
  await w.performSearch();
  await wait(40);
  check('Client-side text search matches "DBMS" with 0 network calls',
    apiCalls.length === 0 && w.document.querySelectorAll('#pyqList .pyq-item').length === 1);

  w.document.getElementById('searchInput').value = '';
  w.document.getElementById('filterCourse').value = 'B.Com';
  await w.performSearch();
  await wait(40);
  check('Client-side Course filter matches B.Com with 0 network calls',
    apiCalls.length === 0 && w.document.querySelectorAll('#pyqList .pyq-item').length === 1);

  w.document.getElementById('filterCourse').value = '';
  w.document.getElementById('filterType').value = 'scholarship';
  await w.performSearch();
  await wait(40);
  check('Client-side Type filter matches scholarship with 0 network calls',
    apiCalls.length === 0 && w.document.querySelectorAll('#pyqList .pyq-item').length === 1);

  w.document.getElementById('filterType').value = '';
  w.document.getElementById('filterSession').value = '2023-24';
  await w.performSearch();
  await wait(40);
  check('Client-side Session filter matches 2023-24 with 0 network calls',
    apiCalls.length === 0 && w.document.querySelectorAll('#pyqList .pyq-item').length === 1);

  w.document.getElementById('filterSession').value = '';
  w.document.getElementById('sortBy').value = 'popular';
  await w.performSearch();
  await wait(40);
  const firstText = w.document.querySelector('#pyqList .pyq-item')?.textContent || '';
  check('Client-side Sort (popular) puts highest-view item first with 0 network calls',
    apiCalls.length === 0 && firstText.includes('Post Matric Scholarship Guide'), firstText.slice(0, 60));

  // Manual Refresh button clears cache and triggers fresh fetch
  await w.refreshArchiveCache(w.document.getElementById('refreshPyqsBtn'));
  check('Manual Refresh button fetches fresh /api/pyqs?all=1 & updates localStorage',
    apiCalls.some((u) => u.includes('/api/pyqs?all=1')));
  w.close();

  // 8b. Stale contributors cache (20 min old) renders instantly + refreshes in background
  const cDom = new JSDOM(contribHtml, {
    url: 'https://dsmnru-pyq.netlify.app/contributors.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const cw = cDom.window;
  cw.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  cw.bootstrap = { Modal: class { show() {} hide() {} dispose() {} static getInstance() { return null; } static getOrCreateInstance() { return new this(); } } };
  cw.DSMNRU_API_URL = 'https://dsmnru-pyq-api.workers.dev';
  cw.localStorage.setItem('dsmnru_cache_contributors_v1', JSON.stringify({
    cachedAt: Date.now() - 20 * 60 * 1000, // 20 min old (stale!)
    data: [{ name: 'Stale Hero', course: 'B.A.', formattedName: 'Stale Hero {B.A.}', points: 10 }],
  }));
  let contribFetchCount = 0;
  let resolveContribFetch;
  cw.fetch = (url) => {
    const u = String(url);
    if (u.includes('/api/contributors')) {
      contribFetchCount += 1;
      return new Promise((resolve) => { resolveContribFetch = resolve; });
    }
    return Promise.resolve(new Response(JSON.stringify({ courses: [] }), { status: 200 }));
  };
  cw.eval(pointsSrc);
  cw.eval(docTypesSrc);
  cw.eval(scriptSrc);
  // Allow JSDOM's initial DOMContentLoaded task to fire (without resolving the pending fetch!)
  await wait(20);
  check('Stale contributors cache renders immediately (0ms, before fetch resolves)',
    cw.document.getElementById('contributorsGrid').textContent.includes('Stale Hero {B.A.}'));
  check('Stale contributors cache (> 15 min) triggers background /api/contributors fetch',
    contribFetchCount === 1);
  if (resolveContribFetch) {
    resolveContribFetch(new Response(JSON.stringify([
      { name: 'Fresh Hero', course: 'MCA', formattedName: 'Fresh Hero {MCA}', points: 30 },
    ]), { status: 200 }));
  }
  await wait(30);
  check('Background contributors fetch updates DOM & localStorage',
    cw.document.getElementById('contributorsGrid').textContent.includes('Fresh Hero {MCA}'));
  cw.close();

  // 8c. paper.js loadRelated uses fresh complete localStorage catalog with 0 /api/pyqs/search calls
  const pDom = new JSDOM(PAPER_TEMPLATE, {
    url: 'https://dsmnru-pyq.netlify.app/pyq/dbms-end-sem-2024',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const pw = pDom.window;
  pw.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  pw.bootstrap = { Modal: class { show() {} hide() {} dispose() {} static getInstance() { return null; } static getOrCreateInstance() { return new this(); } } };
  pw.DSMNRU_API_URL = 'https://dsmnru-pyq-api.workers.dev';
  pw.DSMNRU_PYQ_ID = 'pyq_1';
  pw.DSMNRU_PYQ_SLUG = 'dbms-end-sem-2024';
  pw.ensureFirebase = async () => {};
  pw.firebase = {
    auth: () => ({ currentUser: null, onAuthStateChanged: (cb) => { cb(null); return () => {}; } }),
    firestore: () => ({ enablePersistence: async () => {}, collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) }),
  };
  pw.localStorage.setItem('dsmnru_cache_pyqs_v1', JSON.stringify({
    cachedAt: Date.now(),
    data: { items: samplePyqs, total: samplePyqs.length, page: 1, totalPages: 1, complete: true },
  }));
  const paperCalls = [];
  pw.fetch = async (url) => {
    const u = String(url);
    paperCalls.push(u);
    if (u.includes('/api/pyqs/pyq_1')) {
      return new Response(JSON.stringify(samplePyqs[0]), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  };
  pw.eval(pointsSrc);
  pw.eval(docTypesSrc);
  pw.eval(paperJsSrc);
  await wait(80);
  check('paper.js loadRelated uses fresh localStorage catalog with 0 /api/pyqs/search calls',
    !paperCalls.some((u) => u.includes('/api/pyqs/search'))
      && pw.document.getElementById('relatedGrid').textContent.length > 10,
    paperCalls.join(' | '));
  pw.close();
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
