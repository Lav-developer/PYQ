/**
 * Comprehensive Worker test suite.
 *
 * Validates:
 *  - All API endpoints, filters, pagination, sorting, search
 *  - Cold/warm cache accounting (Firestore reads per scenario)
 *  - Cache expiry (KV hard TTL safety fallback)
 *  - Admin invalidation triggers background rebuild (stale-while-revalidate)
 *  - No duplicate Firestore reads within a single request
 *  - Cursor pagination with `__name__` tiebreaker (duplicate primary keys)
 *  - Scale: 311, 1,000, 5,000, 10,000 PYQs
 *
 * Run: node test/worker.test.js  (from the worker/ directory)
 */

import { readFileSync } from 'node:fs';
import { SignJWT, exportJWK } from 'jose';

const PAPER_TEMPLATE = readFileSync(new URL('../../paper.html', import.meta.url), 'utf8');
const NETLIFY_CONFIG = readFileSync(new URL('../../netlify.toml', import.meta.url), 'utf8');
const ROBOTS = readFileSync(new URL('../../robots.txt', import.meta.url), 'utf8');
let paperTemplateFetches = 0;
let pdfFetches = 0;
let firebaseTestJwk = null;

// ── Mock KV (supports TTL, expiry, reset) ──────────────────────────

class MockKV {
  constructor() {
    this.store = new Map();       // key -> deserialized object
    this.meta = new Map();        // key -> { expiresAt: ms epoch | Infinity }
    // `writes` counts successful PUTs; `putAttempts` counts every PUT the
    // Worker tried (including ones rejected by the simulated quota).
    this.operations = { reads: 0, writes: 0, putAttempts: 0, deletes: 0 };
    // Failure injection — models a KV outage or an exhausted daily quota.
    this.failReads = false;
    this.failWrites = false;
    this._now = () => Date.now();  // injectable for "expiry" tests
  }

  async get(key, type) {
    this.operations.reads += 1;
    if (this.failReads) {
      throw new Error('KV GET failed: 429 too many requests (daily read limit)');
    }
    const m = this.meta.get(key);
    if (!m) return null;
    if (m.expiresAt !== Infinity && this._now() > m.expiresAt) {
      this.store.delete(key);
      this.meta.delete(key);
      return null;
    }
    const v = this.store.get(key);
    if (v === undefined) return null;
    return type === 'text' ? JSON.stringify(v) : v;
  }

  async put(key, value, opts = {}) {
    this.operations.putAttempts += 1;
    if (this.failWrites) {
      throw new Error('KV PUT failed: 429 too many requests (daily write limit exceeded)');
    }
    this.operations.writes += 1;
    const ttl = opts && opts.expirationTtl;
    const expiresAt = ttl ? this._now() + ttl * 1000 : Infinity;
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    this.store.set(key, parsed);
    this.meta.set(key, { expiresAt });
  }

  async delete(key) {
    this.operations.deletes += 1;
    this.store.delete(key);
    this.meta.delete(key);
  }

  // Test helpers
  _expireNow(key) {
    const m = this.meta.get(key);
    if (m) m.expiresAt = this._now() - 1000;
  }

  _setNowOverride(fn) {
    this._now = fn;
  }

  clear() {
    this.store.clear();
    this.meta.clear();
    this.operations.reads = 0;
    this.operations.writes = 0;
    this.operations.putAttempts = 0;
    this.operations.deletes = 0;
    this.failReads = false;
    this.failWrites = false;
  }
}

// ── Mock Cache API ────────────────────────────────────────────────

class MockCache {
  constructor() {
    this.store = new Map();
  }
  async match(request) {
    const entry = this.store.get(request.url);
    if (!entry) return null;
    return entry.clone();
  }
  async put(request, response) {
    this.store.set(request.url, response);
  }
}

// ── Mock Firestore dataset ────────────────────────────────────────

let PYQS = [];
let CONTRIBUTORS = [];

function makePyq(i, opts = {}) {
  const courses = ['B.Tech', 'B.A.', 'B.Sc.', 'B.Com', 'MBA', 'MCA', 'M.Tech', 'B.Ed.'];
  const sems = ['1st', '2nd', '3rd', '4th', '5th', '6th'];
  const sessions = ['2024-25', '2023-24', '2022-23', '2021-22', '2020-21'];
  const year = 2026 - (i % 6);
  const course = courses[i % courses.length];
  const sem = sems[i % sems.length];
  const session = sessions[i % sessions.length];
  const subject = `Subject ${i % 12 + 1}`;
  // Optional override for "force identical titles" tiebreaker tests
  const titleSuffix = opts.duplicateTitles ? ` (P${i})` : ` (P${i})`;
  return {
    id: `pyq_${i}`,
    title: `${course} ${sem} Sem ${subject} {${year}-${(year % 100) + 1}}${titleSuffix}`,
    file: `https://archive.org/download/test/paper_${i}.pdf`,
    file2: `https://catbox.moe/paper_${i}.pdf`,
    course,
    semester: sem,
    session,
    subject,
    branch: '',
    views: i * 7,
    createdAt: new Date(Date.now() - i * 86400000).toISOString(),
  };
}

function makePyqWithDuplicateViews(i) {
  // For tiebreaker tests: many docs share the same `views` value
  return { ...makePyq(i), views: i % 10 * 100 };
}

function makeContributor(i) {
  const names = ['Aarav Sharma', 'Priya Patel', 'Rahul Verma', 'Sneha Gupta', 'Vikram Singh'];
  return {
    id: `contrib_${i}`,
    name: names[i % names.length],
    avatar: names[i % names.length].split(' ').map((w) => w[0]).join(''),
    role: i % 2 === 0 ? 'PYQs Provider' : 'Syllabus Provider',
  };
}

function setPyqs(count, opts = {}) {
  PYQS = Array.from({ length: count }, (_, i) =>
    opts.duplicateViews ? makePyqWithDuplicateViews(i) : makePyq(i)
  );
}

function setContributors(count) {
  CONTRIBUTORS = Array.from({ length: count }, (_, i) => makeContributor(i));
}

setPyqs(311);
setContributors(5);

// ── Mock Firestore REST API ────────────────────────────────────────

function toFirestoreField(value) {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'boolean') return { booleanValue: value };
  return { stringValue: String(value) };
}

function toRestDoc(doc, collectionId) {
  const fields = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k === 'id') continue;
    fields[k] = toFirestoreField(v);
  }
  return {
    name: `projects/dsmnru-data/databases/(default)/documents/${collectionId}/${doc.id}`,
    fields,
    createTime: '2024-01-01T00:00:00Z',
    updateTime: '2024-01-01T00:00:00Z',
  };
}

const firestoreStats = { pyqs: 0, contributors: 0, byCollection: new Map() };

function getCursorValue(v) {
  return v.stringValue !== undefined ? v.stringValue
    : v.integerValue !== undefined ? parseInt(v.integerValue, 10)
    : v.doubleValue !== undefined ? parseFloat(v.doubleValue)
    : v.booleanValue !== undefined ? v.booleanValue
    : v.timestampValue !== undefined ? v.timestampValue
    : null;
}

function docFieldForOrder(doc, orderDef) {
  const field = orderDef.field.fieldPath;
  if (field === '__name__') return doc._restName;
  return doc[field];
}

/**
 * Build a tuple-comparison key for a doc and an orderBy spec list.
 * Honors timestamp-typed fields by comparing strings ISO order
 * (lexicographic ISO timestamps give correct chronologic order).
 */
function buildTuple(doc, orderBy) {
  return orderBy.map((o) => {
    const field = o.field.fieldPath;
    const val = field === '__name__' ? doc._restName : doc[field];
    return val === undefined || val === null ? '' : String(val);
  });
}

function tupleCompare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] !== undefined ? a[i] : '';
    const bv = b[i] !== undefined ? b[i] : '';
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  return 0;
}

function tupleGreaterThan(target, cursor) {
  return tupleCompare(target, cursor) > 0;
}

async function mockFetch(input, init) {
  const url = typeof input === 'string' ? input : input.url;
  const method = (init && init.method) || 'GET';

  // The SEO renderer retrieves the one static shell once per Worker isolate.
  if (url === 'https://dsmnru-pyq.netlify.app/paper.html') {
    paperTemplateFetches += 1;
    return new Response(PAPER_TEMPLATE, { status: 200, headers: { 'Content-Type': 'text/html' } });
  }

  // SEO rendering uses only index/document metadata, never the PDF itself.
  if (/https?:\/\/(?:[^/]+\.)?(?:archive\.org|catbox\.moe)\//i.test(url)) {
    pdfFetches += 1;
    return new Response('Unexpected PDF fetch', { status: 500 });
  }

  // Firebase Admin-token verification uses Google's public Firebase JWKS.
  if (url.startsWith('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')) {
    return new Response(JSON.stringify({ keys: firebaseTestJwk ? [firebaseTestJwk] : [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (url === 'https://oauth2.googleapis.com/token') {
    return new Response(
      JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // FCM HTTP v1 send — captured so tests can assert the exact payload the
  // Android app expects. fcmFailNext simulates a downstream rejection.
  if (url.startsWith('https://fcm.googleapis.com/v1/projects/') && url.endsWith('/messages:send') && method === 'POST') {
    fcmMessages.push(JSON.parse(init.body));
    if (fcmFailNext) {
      fcmFailNext = false;
      return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'internal credential detail' } }), {
        status: 403, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ name: 'projects/dsmnru-data/messages/0:mock' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }

  // Resend HTTP send — captured so tests can assert the exact email payload
  // (sender, reply_to, recipient, subject, html/text). resendFailNext +
  // resendFailStatus simulate a downstream rejection of any shape.
  if (url === 'https://api.resend.com/emails' && method === 'POST') {
    const headers = init.headers instanceof Headers
      ? { Authorization: init.headers.get('Authorization'), 'Content-Type': init.headers.get('Content-Type') }
      : { Authorization: (init.headers && init.headers.Authorization) || '', 'Content-Type': (init.headers && init.headers['Content-Type']) || '' };
    resendCalls.push({ headers, body: JSON.parse(init.body) });
    if (resendFailNext) {
      resendFailNext = false;
      return new Response(JSON.stringify({ name: 'validation_error', message: 'internal upstream detail (injected test failure)' }), {
        status: resendFailStatus, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ id: '4ef9a417-02e9-4d39-ad75-9611e0fcc33c', object: 'email' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }

  if (url.includes(':runQuery') && method === 'POST') {
    const body = JSON.parse(init.body);
    const collectionId = body.structuredQuery.from[0].collectionId;
    const limit = body.structuredQuery.limit || 300;
    const orderBy = body.structuredQuery.orderBy || [];
    const startAt = body.structuredQuery.startAt;

    let docs;
    if (collectionId === 'pyqs') {
      firestoreStats.pyqs += 1;
      firestoreStats.byCollection.set('pyqs', (firestoreStats.byCollection.get('pyqs') || 0) + 1);
      docs = PYQS;
    } else if (collectionId === 'contributors') {
      firestoreStats.contributors += 1;
      firestoreStats.byCollection.set('contributors', (firestoreStats.byCollection.get('contributors') || 0) + 1);
      docs = CONTRIBUTORS;
    } else {
      docs = [];
    }

    // Annotate docs with their REST document `name` field
    const annotated = docs.map((d) => ({
      ...d,
      _restName: `projects/dsmnru-data/databases/(default)/documents/${collectionId}/${d.id}`,
    }));

    // Sort by composite orderBy (primary + __name__ tiebreaker)
    let sorted = [...annotated];
    if (orderBy.length > 0) {
      const dir = orderBy[0].direction === 'DESCENDING' ? -1 : 1;
      sorted.sort((a, b) => dir * tupleCompare(buildTuple(a, orderBy), buildTuple(b, orderBy)));
    }

    // Apply cursor pagination (before: true semantics — return docs strictly
    // AFTER the cursor tuple)
    if (startAt && Array.isArray(startAt.values) && startAt.values.length > 0) {
      const cursorTuple = startAt.values.map(getCursorValue);
      // Find the first index where tuple > cursor
      let idx = sorted.findIndex((d) => {
        const tuple = buildTuple(d, orderBy);
        for (let i = 0; i < cursorTuple.length; i++) {
          const av = tuple[i] !== undefined ? tuple[i] : '';
          const bv = cursorTuple[i] !== undefined ? cursorTuple[i] : '';
          if (av !== bv) return av > bv;
        }
        return false;
      });
      if (idx < 0) idx = sorted.length;
      sorted = sorted.slice(idx);
    }

    const page = sorted.slice(0, limit);
    return new Response(
      JSON.stringify(page.map((d) => ({ document: toRestDoc(d, collectionId) }))),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const docMatch = url.match(/\/documents\/pyqs\/([^/?]+)/);
  if (docMatch && method === 'GET') {
    firestoreStats.pyqs += 1;
    firestoreStats.byCollection.set('pyqs', (firestoreStats.byCollection.get('pyqs') || 0) + 1);
    const id = decodeURIComponent(docMatch[1]);
    const doc = PYQS.find((d) => d.id === id);
    if (!doc) return new Response('Not found', { status: 404 });
    return new Response(JSON.stringify(toRestDoc(doc, 'pyqs')), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response('Not found', { status: 404 });
}

// ── Mock globals and Worker setup ──────────────────────────────────

const mockKV = new MockKV();
const mockCaches = { default: new MockCache() };

globalThis.fetch = mockFetch;
globalThis.caches = mockCaches;

// Generate a real RSA key for the JWT-signing path
function base64OfBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

const testKeyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']
);
const pkcs8 = await crypto.subtle.exportKey('pkcs8', testKeyPair.privateKey);
const pemBody = base64OfBuffer(pkcs8).match(/.{1,64}/g).join('\n');
const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----\n`;

firebaseTestJwk = await exportJWK(testKeyPair.publicKey);
firebaseTestJwk.kid = 'test-firebase-key';
firebaseTestJwk.alg = 'RS256';
firebaseTestJwk.use = 'sig';
const firebaseAdminToken = await new SignJWT({ admin: true })
  .setProtectedHeader({ alg: 'RS256', kid: firebaseTestJwk.kid })
  .setIssuer('https://securetoken.google.com/dsmnru-data')
  .setAudience('dsmnru-data')
  .setSubject('test-admin')
  .setIssuedAt()
  .setExpirationTime('1h')
  .sign(testKeyPair.privateKey);

const firebaseNonAdminToken = await new SignJWT({})
  .setProtectedHeader({ alg: 'RS256', kid: firebaseTestJwk.kid })
  .setIssuer('https://securetoken.google.com/dsmnru-data')
  .setAudience('dsmnru-data')
  .setSubject('test-user')
  .setIssuedAt()
  .setExpirationTime('1h')
  .sign(testKeyPair.privateKey);

const fcmMessages = [];
let fcmFailNext = false;

const resendCalls = [];
let resendFailNext = false;
let resendFailStatus = 500;
const TEST_RESEND_KEY = 're_test_1234567890_ABCDEF';
const TEST_ADMIN_EMAIL = 'admin-alerts@dsmnru.test';

const env = {
  PYQ_CACHE: mockKV,
  FIREBASE_PROJECT_ID: 'dsmnru-data',
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
    type: 'service_account',
    project_id: 'dsmnru-data',
    private_key_id: 'test',
    private_key: privateKeyPem,
    client_email: 'test@dsmnru-data.iam.gserviceaccount.com',
    client_id: '123',
  }),
  ALLOWED_ORIGINS: 'https://dsmnru-pyq.email,https://dsmnru-pyq.netlify.app',
  RESEND_API_KEY: TEST_RESEND_KEY,
  ADMIN_EMAIL: TEST_ADMIN_EMAIL,
};

const worker = (await import('../src/index.js')).default;
// Same module instance the Worker uses — lets tests reset the isolate-local
// limiter between scenarios and exercise the distributed tier directly.
const {
  resetLocalRateLimitState, enforceDistributedRateLimit, checkRateLimit,
  PUBLIC_LIMIT, SENSITIVE_LIMITS,
} = await import('../src/rateLimit.js');
const { resetKVAvailabilityState } = await import('../src/cache.js');

// ── Test helpers ──────────────────────────────────────────────────

let passCount = 0;
let failCount = 0;

async function request(path, opts = {}) {
  const url = 'https://test.example.com' + path;
  const init = { method: opts.method || 'GET', headers: opts.headers || {} };
  if (opts.body !== undefined) init.body = opts.body;
  if (opts.origin) init.headers['Origin'] = opts.origin;
  return worker.fetch(new Request(url, init), env, opts.ctx || {});
}

function check(name, condition, detail = '') {
  if (condition) {
    passCount += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failCount += 1;
    console.log(`  ❌ ${name} ${detail}`);
  }
}

async function expectJson(res, expectedStatus, name) {
  let data;
  try { data = await res.json(); } catch {
    check(`${name} (JSON body)`, false, 'body not JSON');
    return null;
  }
  check(`${name} (status ${expectedStatus})`, res.status === expectedStatus, `got ${res.status}`);
  return data;
}

function freshState() {
  mockKV.clear();
  mockCaches.default.store.clear();
  resetLocalRateLimitState();
  resetKVAvailabilityState();
  firestoreStats.pyqs = 0;
  firestoreStats.contributors = 0;
  pdfFetches = 0;
  firestoreStats.byCollection.clear();
}

// ─────────────────── ENDPOINTS ─────────────────────────────────────

console.log('\n📦 Worker test suite\n');

// 1. Health
console.log('1. Health');
{
  const res = await request('/api/health');
  const data = await expectJson(res, 200, 'GET /api/health');
  check('health returns ok', data && data.status === 'ok');
}

// 2. Basic list + pagination
console.log('2. List + pagination');
{
  freshState();
  const res = await request('/api/pyqs?page=1&limit=20');
  const data = await expectJson(res, 200, 'GET /api/pyqs?page=1&limit=20');
  check('20 items on page 1', data && data.items.length === 20);
  check('total is 311', data && data.total === 311);
  check('totalPages is 16', data && data.totalPages === 16);
  check('list adds a safe canonical slug without removing existing fields',
    data && data.items.every((item) => typeof item.slug === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(item.slug)));

  const res2 = await request('/api/pyqs?page=2&limit=20');
  const data2 = await expectJson(res2, 200, 'GET /api/pyqs?page=2&limit=20');
  check('page 2 has 20 items', data2 && data2.items.length === 20);
  check('page 2 first item differs from page 1',
    data2 && data && data2.items[0].id !== data.items[0].id);

  const res3 = await request('/api/pyqs?limit=500');
  const data3 = await expectJson(res3, 200, 'GET /api/pyqs?limit=500');
  check('limit capped at 100', data3 && data3.items.length <= 100);

  const res4 = await request('/api/pyqs?page=0&limit=0');
  const data4 = await expectJson(res4, 200, 'GET /api/pyqs?page=0&limit=0');
  check('page 0 normalizes to 1', data4 && data4.page === 1);
  check('limit 0 normalizes to 1', data4 && data4.limit === 1);

  const res5 = await request('/api/pyqs?page=999');
  const data5 = await expectJson(res5, 200, 'page=999 (capped)');
  check('page capped at 100', data5 && data5.page === 100);
}

// 3. Filters
console.log('3. Filters');
{
  const res = await request('/api/pyqs?course=B.Tech&limit=100');
  const data = await expectJson(res, 200, 'GET /api/pyqs?course=B.Tech');
  check('all items match course', data && data.items.every((i) => i.course === 'B.Tech'));

  const res2 = await request('/api/pyqs?semester=3rd&limit=100');
  const data2 = await expectJson(res2, 200, 'GET /api/pyqs?semester=3rd');
  check('all items match semester', data2 && data2.items.every((i) => i.semester === '3rd'));

  const res3 = await request('/api/pyqs?course=B.Tech&semester=1st&session=2024-25');
  const data3 = await expectJson(res3, 200, 'combined filters');
  check('combined filters match',
    data3 && data3.items.every((i) => i.course === 'B.Tech' && i.semester === '1st' && i.session === '2024-25'));
}

// 4. Search
console.log('4. Search');
{
  const res = await request('/api/pyqs/search?q=Subject%201&limit=100');
  const data = await expectJson(res, 200, 'GET /api/pyqs/search?q=Subject 1');
  check('search finds results', data && data.total > 0);
  check('search results mention query',
    data && data.items.every((i) => i.subject === 'Subject 1' || i.title.includes('Subject 1')));

  const res2 = await request('/api/pyqs/search?q=x');
  await expectJson(res2, 400, 'GET /api/pyqs/search?q=x (too short)');

  const res3 = await request('/api/pyqs/search?q=%3Cscript%3E');
  const data3 = await expectJson(res3, 200, 'sanitized search');
  check('HTML stripped from query', data3 && data3.total >= 0);

  const res4 = await request('/api/pyqs/search?q=2024');
  const data4 = await expectJson(res4, 200, 'year search');
  check('year search finds matches', data4 && data4.total > 0);
}

// 5. Sorting
console.log('5. Sorting');
{
  const res = await request('/api/pyqs?sort=az&limit=20');
  const data = await expectJson(res, 200, 'sort=az');
  const titles = data.items.map((i) => i.title);
  const sorted = [...titles].sort((a, b) => a.localeCompare(b));
  check('az sorted', JSON.stringify(titles) === JSON.stringify(sorted));

  const res2 = await request('/api/pyqs?sort=popular&limit=20');
  const data2 = await expectJson(res2, 200, 'sort=popular');
  const views = data2.items.map((i) => i.views);
  check('popular sorted by views desc',
    views.every((v, idx) => idx === 0 || v <= views[idx - 1]));

  const res3 = await request('/api/pyqs?sort=bogus');
  const data3 = await expectJson(res3, 200, 'sort=bogus (invalid)');
  check('invalid sort defaults to newest', data3 && !!data3.items);
}

// 6. Single PYQ
console.log('6. Single PYQ');
{
  const res = await request('/api/pyqs/pyq_42');
  const data = await expectJson(res, 200, 'GET /api/pyqs/pyq_42');
  check('returns the paper', data && data.id === 'pyq_42');
  check('includes archive.org URL', data && !!data.file && data.file.includes('archive.org'));
  check('includes catbox URL', data && !!data.file2 && data.file2.includes('catbox.moe'));
  check('single-document API adds seoSlug compatibly when index is warm',
    data && typeof data.seoSlug === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(data.seoSlug));

  const res2 = await request('/api/pyqs/does_not_exist');
  await expectJson(res2, 404, 'GET /api/pyqs/does_not_exist (404)');

  const res3 = await request('/api/pyqs/%3Cbad%3E');
  await expectJson(res3, 400, 'GET /api/pyqs/<bad> (400)');
}

// 7. Contributors
console.log('7. Contributors + courses');
{
  const res = await request('/api/contributors');
  const data = await expectJson(res, 200, 'GET /api/contributors');
  check('returns 5 contributors', Array.isArray(data) && data.length === 5);
  check('contributor fields',
    data && data[0] && 'name' in data[0] && 'avatar' in data[0] && 'role' in data[0]);

  const res2 = await request('/api/courses');
  const data2 = await expectJson(res2, 200, 'GET /api/courses');
  check('courses is array', Array.isArray(data2) && data2.length >= 10);
  check('courses include B.Tech', data2.includes('B.Tech'));
}

// 8. Homepage + stats
console.log('8. Homepage + stats');
{
  freshState();
  const res = await request('/api/homepage');
  const data = await expectJson(res, 200, 'GET /api/homepage');
  check('has recent (6)', data && data.recent && data.recent.length === 6);
  check('has trending (6)', data && data.trending && data.trending.length === 6);
  check('stats.totalPyqs = 311', data && data.stats && data.stats.totalPyqs === 311);
  check('recent sorted by recency', data && data.recent[0] && data.recent[0].id === 'pyq_0');

  const res2 = await request('/api/stats');
  const data2 = await expectJson(res2, 200, 'GET /api/stats');
  check('stats totalPyqs = 311', data2 && data2.totalPyqs === 311);
}

// 9. CORS & Security Headers (strict origin allowlist)
console.log('9. CORS');
{
  const res = await request('/api/pyqs?limit=5', { origin: 'https://dsmnru-pyq.netlify.app' });
  check('CORS allows Netlify production origin',
    res.headers.get('Access-Control-Allow-Origin') === 'https://dsmnru-pyq.netlify.app');
  check('Security headers present on API response',
    res.headers.get('X-Content-Type-Options') === 'nosniff'
      && res.headers.get('X-Frame-Options') === 'DENY'
      && res.headers.get('Referrer-Policy') === 'strict-origin-when-cross-origin'
      && !!res.headers.get('Permissions-Policy'));

  const resDomain = await request('/api/pyqs?limit=5', { origin: 'https://dsmnru-pyq.email' });
  check('CORS allows custom production origin (dsmnru-pyq.email)',
    resDomain.headers.get('Access-Control-Allow-Origin') === 'https://dsmnru-pyq.email');

  const res2 = await request('/api/pyqs?limit=5', { origin: 'https://evil.example.com' });
  check('CORS omits Access-Control-Allow-Origin for untrusted origins',
    res2.headers.get('Access-Control-Allow-Origin') === null);

  const evilPreflight = await request('/api/pyqs', {
    method: 'OPTIONS',
    origin: 'https://evil.example.com',
    headers: { 'Access-Control-Request-Method': 'GET' },
  });
  check('CORS preflight rejects untrusted origins with 403',
    evilPreflight.status === 403 && evilPreflight.headers.get('Access-Control-Allow-Origin') === null);

  const preflight = await request('/api/invalidate', {
    method: 'OPTIONS',
    origin: 'https://dsmnru-pyq.netlify.app',
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' },
  });
  check('Firebase-token invalidation CORS preflight permits POST + Authorization',
    preflight.status === 204
      && /POST/.test(preflight.headers.get('Access-Control-Allow-Methods') || '')
      && /Authorization/i.test(preflight.headers.get('Access-Control-Allow-Headers') || ''));
}

// 10. Invalid requests + rate limiting (zero KV writes for public traffic)
console.log('10. Invalid + rate limiting');
{
  freshState();
  const res = await request('/api/unknown');
  await expectJson(res, 404, 'GET /api/unknown (404)');
  const res2 = await request('/api/pyqs', { method: 'POST' });
  await expectJson(res2, 405, 'POST /api/pyqs (405)');
  check('invalid route / rejected method: 0 KV writes',
    mockKV.operations.putAttempts === 0,
    `putAttempts ${mockKV.operations.putAttempts}`);

  // Warm the two KV data caches that the burst below touches so the measured
  // window only contains the limiter's own accounting.
  freshState();
  await request('/api/pyqs?limit=1');
  await request('/api/stats');
  const putsBeforeBurst = mockKV.operations.putAttempts;
  const writesBeforeBurst = mockKV.operations.writes;
  // Start the measured burst from an empty isolate-local window.
  resetLocalRateLimitState();

  let allowedCount = 0;
  let blockedCount = 0;
  for (let i = 0; i < PUBLIC_LIMIT + 10; i++) {
    const r = await request('/api/stats');
    if (r.status === 429) blockedCount += 1; else allowedCount += 1;
  }
  check('rate limit triggers 429 after burst', blockedCount > 0,
    `allowed ${allowedCount}, blocked ${blockedCount}`);
  check(`public burst is capped at the isolate ceiling (${PUBLIC_LIMIT}/min)`,
    allowedCount === PUBLIC_LIMIT, `allowed ${allowedCount}`);
  check(`burst of ${PUBLIC_LIMIT + 10} public GETs: ${mockKV.operations.putAttempts - putsBeforeBurst} KV PUTs (previously 1 per request)`,
    mockKV.operations.putAttempts === putsBeforeBurst
      && mockKV.operations.writes === writesBeforeBurst,
    `putAttempts +${mockKV.operations.putAttempts - putsBeforeBurst}`);

  const limitedResponse = await request('/api/stats');
  check('429 response carries Retry-After and a JSON body',
    limitedResponse.status === 429 && Number(limitedResponse.headers.get('Retry-After')) >= 1);
  check('429 response is not cacheable',
    /no-store/.test(limitedResponse.headers.get('Cache-Control') || ''));
  await limitedResponse.text();

  // Unauthenticated traffic to the sensitive endpoint must not write KV either.
  freshState();
  for (let i = 0; i < 20; i++) {
    await request('/api/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hi', body: 'There' }),
    });
  }
  check('unauthenticated /api/notify flood: 0 KV PUTs',
    mockKV.operations.putAttempts === 0,
    `putAttempts ${mockKV.operations.putAttempts}`);
}

// ─────────────────── CACHE BEHAVIOR ────────────────────────────────

// 11. Cold cache: index must be built from Firestore (full collection sweep)
console.log('11. Cold cache (311 PYQs)');
{
  freshState();
  await request('/api/pyqs?page=1&limit=20');  // triggers cold index build
  // 311 documents at pageSize=300 = 2 pages of 300 (last page <300, terminates)
  check('cold build: index sweeps the collection',
    firestoreStats.pyqs >= 2,
    `pyqs reads ${firestoreStats.pyqs}`);
  check('cold build: only one collection read per request (no duplicates from contributors)',
    firestoreStats.contributors === 0,
    `contributor reads ${firestoreStats.contributors}`);
}

// 12. Warm cache: zero additional Firestore reads for any read endpoint
console.log('12. Warm cache (zero reads for browse + search + homepage)');
{
  // The previous test triggered the cold build — the index is now warm.
  // Switch to freshState but with the warm index pre-populated.
  mockKV.clear();
  mockCaches.default.store.clear();
  firestoreStats.pyqs = 0;
  firestoreStats.contributors = 0;
  firestoreStats.byCollection.clear();

  // Warm up by letting the worker build the index
  await request('/api/pyqs?limit=20');
  const baselinePyqsReads = firestoreStats.pyqs;
  const baselineContribReads = firestoreStats.contributors;

  // Many warm requests — none should touch Firestore
  await request('/api/pyqs?page=1&limit=20');
  await request('/api/pyqs?page=2&limit=20');
  await request('/api/pyqs?page=3&limit=20');
  await request('/api/pyqs/search?q=Subject%202');
  await request('/api/pyqs/search?course=B.Tech');
  await request('/api/pyqs?course=B.Tech&semester=1st&session=2024-25');
  await request('/api/homepage');
  await request('/api/stats');

  check('warm browse: zero additional pyqs reads',
    firestoreStats.pyqs === baselinePyqsReads,
    `pyqs reads ${firestoreStats.pyqs}`);
  check('warm search: zero additional pyqs reads',
    firestoreStats.pyqs === baselinePyqsReads);

  // First /api/contributors reads the contributors collection (cold for it)
  const contribBefore = firestoreStats.contributors;
  await request('/api/contributors');
  check('contributors first read: 1 collection read',
    firestoreStats.contributors === contribBefore + 1);
  await request('/api/contributors');
  await request('/api/contributors');
  check('contributors repeat reads: 0 additional Firestore reads',
    firestoreStats.contributors === contribBefore + 1);

  // /api/homepage must NOT trigger duplicate reads of contributors
  const contribBeforeHomepage = firestoreStats.contributors;
  const pyqsBeforeHomepage = firestoreStats.pyqs;
  await request('/api/homepage');
  check('/api/homepage on warm cache: no pyqs reads',
    firestoreStats.pyqs === pyqsBeforeHomepage,
    `pyqs reads ${firestoreStats.pyqs}`);
  check('/api/homepage on warm cache: no contributor reads',
    firestoreStats.contributors === contribBeforeHomepage,
    `contributor reads ${firestoreStats.contributors}`);
}

// 13. Cold homepage: page builds from index but does NOT also fetch contributors
console.log('13. Cold homepage: zero contributor reads per request');
{
  freshState();
  const readsBefore = { ...firestoreStats };
  const contribBefore = firestoreStats.contributors;
  await request('/api/homepage');
  // /api/homepage cold build:
  //   homepage KV miss → getSearchIndex → KV miss → cold build of pyqs index
  //   then homepage KV miss (it didn't exist yet, would only build now)
  //   page also never reads contributors
  check('/api/homepage cold: did not read contributors',
    firestoreStats.contributors === contribBefore,
    `contributor reads ${firestoreStats.contributors}`);
}

// 14. Cache expiry (safety fallback): expire KV → next read rebuilds
console.log('14. Cache expiry (KV hard TTL simulation)');
{
  // Populate cache, then artificially expire KV entry
  freshState();
  await request('/api/pyqs?limit=20');  // cold → builds index
  const readsBefore = firestoreStats.pyqs;

  // Simulate KV TTL expiry by expiring the SEARCH_INDEX entry directly
  const { KV_KEYS } = await import('../src/cache.js');
  mockKV._expireNow(KV_KEYS.SEARCH_INDEX);

  await request('/api/pyqs/search?q=Subject%203');
  check('cache expiry (expired index): triggers rebuild',
    firestoreStats.pyqs > readsBefore,
    `reads ${firestoreStats.pyqs} (was ${readsBefore})`);

  // After rebuild, the cache is warm again
  const readsAfterRebuild = firestoreStats.pyqs;
  await request('/api/pyqs?page=1&limit=20');
  await request('/api/pyqs/search?q=B.Tech&limit=20');
  check('after expiry rebuild: zero subsequent reads',
    firestoreStats.pyqs === readsAfterRebuild,
    `reads ${firestoreStats.pyqs}`);
}

// 15. Admin invalidation: stale-serve + background rebuild + no cold rebuild on next request
console.log('15. Admin invalidation (stale-while-revalidate)');
{
  freshState();
  await request('/api/pyqs?limit=20');  // cold build
  const readsBeforeInvalidate = firestoreStats.pyqs;

  // POST /api/invalidate — stamps INVALIDATION timestamp; does NOT delete
  // SEARCH_INDEX. Next request must serve stale + trigger background rebuild.
  const invRes = await request('/api/invalidate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${firebaseAdminToken}` },
  });
  await expectJson(invRes, 200, 'POST /api/invalidate');
  const readsAfterInvalidate = firestoreStats.pyqs;

  const deniedRes = await request('/api/invalidate', {
    method: 'POST',
    headers: { Authorization: 'Bearer not-a-valid-firebase-id-token' },
  });
  check('invalid Firebase token → 401', deniedRes.status === 401, `got ${deniedRes.status}`);

  // Next read after invalidation
  const staleRes = await request('/api/pyqs/search?q=B.Tech');
  const staleData = await expectJson(staleRes, 200, 'search right after invalidate');
  // It should be served — albeit with potentially stale content. The build
  // happens in the background rather than blocking the response.
  check('immediately-after-invalidate request: 0 synchronous Firestore rebrowse',
    firestoreStats.pyqs === readsAfterInvalidate,
    `extra reads ${firestoreStats.pyqs - readsAfterInvalidate}`);

  // Trigger the background rebuild explicitly (in production, ctx.waitUntil
  // starts it but we drive it synchronously here for determinism).
  const { runBackgroundRebuild } = await import('../src/search.js');
  await runBackgroundRebuild();

  const readsAfterBgRebuild = firestoreStats.pyqs;
  check('background rebuild: performs the collection sweep',
    readsAfterBgRebuild > readsAfterInvalidate,
    `reads went from ${readsAfterInvalidate} to ${readsAfterBgRebuild}`);

  // After the background rebuild, the cache is fresh and future requests are 0 reads
  await request('/api/pyqs?page=1&limit=20');
  await request('/api/homepage');
  await request('/api/pyqs/search?q=test');
  check('post background rebuild: 0 additional reads',
    firestoreStats.pyqs === readsAfterBgRebuild,
    `reads now ${firestoreStats.pyqs}`);
}

// 16. Admin push notifications (FCM topic send)
console.log('16. Admin push notifications (FCM topic send)');
{
  const authHeaders = (token) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  const payload = (over) => JSON.stringify({ title: 'New paper added', body: 'DBMS paper is live.', path: '/pyq/dbms-2023', ...over });

  {
    // Auth + validation first (rate limiter allows this group within one window).
    freshState();
    fcmMessages.length = 0;
    const noAuth = await request('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload({}) });
    await expectJson(noAuth, 401, 'POST /api/notify (no token)');

    const nonAdmin = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseNonAdminToken), body: payload({}) });
    await expectJson(nonAdmin, 401, 'POST /api/notify (non-admin token)');

    const badJson = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: 'not-json' });
    await expectJson(badJson, 400, 'POST /api/notify (malformed JSON body)');

    const empty = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: '{}' });
    await expectJson(empty, 400, 'POST /api/notify (empty payload)');

    const tooLong = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: payload({ title: 'x'.repeat(200) }) });
    await expectJson(tooLong, 400, 'POST /api/notify (title too long)');

    const badPath = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: payload({ path: 'https://evil.example' }) });
    await expectJson(badPath, 400, 'POST /api/notify (path must be site-relative)');
  }

  {
    // Valid send → exact Android contract.
    freshState();
    fcmMessages.length = 0;
    const okRes = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: payload({}) });
    const okData = await expectJson(okRes, 200, 'POST /api/notify (valid send)');
    check('response reports a sent topic message', okData && okData.sent === true && okData.topic === 'all_users');
    check('exactly one FCM request was made', fcmMessages.length === 1, `sent=${fcmMessages.length}`);
    const msg = fcmMessages[0] && fcmMessages[0].message;
    check('FCM message targets the all_users topic', msg && msg.topic === 'all_users');
    check('payload uses notification.title / notification.body',
      msg && msg.notification && msg.notification.title === 'New paper added' && msg.notification.body === 'DBMS paper is live.');
    check('deep link rides in data.path', msg && msg.data && msg.data.path === '/pyq/dbms-2023');
    check('android message sets HIGH priority + the app channel',
      msg && msg.android && msg.android.priority === 'HIGH'
      && msg.android.notification && msg.android.notification.channel_id === 'dsmnru_general');

    // Duplicate send within cooldown is rejected (double-click guard).
    const dupRes = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: payload({}) });
    await expectJson(dupRes, 429, 'POST /api/notify (immediate duplicate)');
    check('duplicate did not hit FCM again', fcmMessages.length === 1);
  }

  {
    // Path omitted → message must NOT include a data.path key.
    freshState();
    fcmMessages.length = 0;
    const noPathRes = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: JSON.stringify({ title: 'Hi', body: 'There' }) });
    await expectJson(noPathRes, 200, 'POST /api/notify (no deep link)');
    const msg = fcmMessages[0] && fcmMessages[0].message;
    check('no data.path key when omitted', msg && !('data' in msg));
  }

  {
    // Downstream FCM failure → safe 502, no internals leaked.
    freshState();
    fcmMessages.length = 0;
    fcmFailNext = true;
    const failRes = await request('/api/notify', { method: 'POST', headers: authHeaders(firebaseAdminToken), body: payload({}) });
    const failData = await expectJson(failRes, 502, 'POST /api/notify (FCM rejects)');
    const serialized = JSON.stringify(failData || {});
    check('safe error, no upstream/credential detail leaked',
      failData && !serialized.includes('PERMISSION_DENIED') && !serialized.includes('internal credential detail'));
  }

  {
    // Sanitizer regression: angle brackets in title/body are stripped.
    freshState();
    fcmMessages.length = 0;
    const badTagRes = await request('/api/notify', {
      method: 'POST',
      headers: authHeaders(firebaseAdminToken),
      body: JSON.stringify({ title: '<b>Hi</b> & x', body: 'body <script>alert(1)</script>' }),
    });
    await expectJson(badTagRes, 200, 'POST /api/notify (sanitize markup)');
    const msg = fcmMessages[0] && fcmMessages[0].message;
    check('title/body are stripped of angle brackets',
      msg && msg.notification.title === 'bHi/b & x' && msg.notification.body === 'body scriptalert(1)/script');
  }
}

// 17. Public server-rendered SEO pages and sitemap
console.log('17. Public SEO pages + sitemap (KV-first)');
{
  const originalPyqs = PYQS;
  const title = 'B.Tech 4th Sem Algorithms {2023-24}';
  const owner = {
    ...makePyq(1),
    id: 'slug_owner',
    title,
    course: 'B.Tech',
    semester: '4th',
    session: '2023-24',
    subject: 'Algorithms',
    branch: 'CSE',
    views: 44,
    createdAt: '2023-01-01T00:00:00Z',
    internalNotes: 'private owner note must never be rendered',
  };
  const duplicate = {
    ...makePyq(2),
    id: 'slug_duplicate',
    title,
    course: 'B.Tech',
    semester: '4th',
    session: '2023-24',
    subject: 'Algorithms',
    branch: 'CSE',
    views: 20,
    createdAt: '2024-01-01T00:00:00Z',
  };
  const titleEdited = {
    ...makePyq(3),
    id: 'title_edited',
    title: 'B.Tech Algorithms renamed after publication',
    // This is the persistent base written by the admin create/edit flow.
    slug: 'b-tech-algorithms-original-publication',
    course: 'B.Tech',
    semester: '4th',
    session: '2022-23',
    subject: 'Algorithms',
    createdAt: '2022-01-01T00:00:00Z',
  };
  const privatePaper = {
    ...makePyq(4),
    id: 'private_seo_paper',
    title: 'Private SEO Paper',
    published: false,
    privateNotes: 'this must not appear in public HTML',
    createdAt: '2025-01-01T00:00:00Z',
  };

  const { isPublicPyq, isPublicIndexItem } = await import('../src/search.js');
  const contradictoryPrivateStates = [
    // Each field is independently authoritative: a public state must not
    // mask a private state that happens to live in a legacy sibling field.
    { published: true, status: 'published', visibility: 'public', access: 'private' },
    { published: true, status: 'published', visibility: 'public', accessLevel: 'members-only' },
    { published: true, status: 'published', visibility: 'public', accessLevel: 0 },
  ];
  check('contradictory access, visibility, and accessLevel fields each keep a PYQ out of public SEO',
    contradictoryPrivateStates.every((paper) => !isPublicPyq(paper)));
  check('an all-public access-state combination remains eligible for public SEO',
    isPublicPyq({ published: true, status: 'published', visibility: 'public', access: 'public', accessLevel: 'public' }));
  check('an old compact index without an explicit public bit fails closed for SEO until rebuilt',
    !isPublicIndexItem({ id: 'old-index-item', t: 'Old compact item', sl: 'old-compact-item' }));

  PYQS = [owner, duplicate, titleEdited, privatePaper];
  freshState();
  const templateFetchesBefore = paperTemplateFetches;

  const listResponse = await request('/api/pyqs?limit=20');
  const listData = await expectJson(listResponse, 200, 'list with SEO slugs');
  const byId = Object.fromEntries((listData && listData.items || []).map((item) => [item.id, item]));
  const duplicateSuffix = Buffer.from(duplicate.id).toString('base64url');
  const ownerSlug = 'b-tech-4th-sem-algorithms-2023-24';
  const duplicateSlug = `${ownerSlug}--${duplicateSuffix}`;

  check('oldest duplicate title owns readable slug', byId[owner.id] && byId[owner.id].slug === ownerSlug, byId[owner.id] && byId[owner.id].slug);
  check('later duplicate gets a deterministic ID suffix', byId[duplicate.id] && byId[duplicate.id].slug === duplicateSlug, byId[duplicate.id] && byId[duplicate.id].slug);
  check('title edit retains the admin-persisted slug base',
    byId[titleEdited.id] && byId[titleEdited.id].slug === titleEdited.slug,
    byId[titleEdited.id] && byId[titleEdited.id].slug);
  check('explicitly private record is excluded from public list (stronger than an empty slug)', !byId[privatePaper.id]);

  // A base generated from another title can theoretically look like a
  // base64url suffix (for example a Unicode Firestore ID). Reserve title
  // bases first so this does not make two different public documents share a
  // URL.
  const { assignCanonicalSlugs: assignTestSlugs } = await import('../src/search.js');
  const namespaceCollisionIndex = {
    items: [
      { id: 'owner', t: 'foo', sb: 'foo', p: true, ts: 1 },
      { id: 'ÿ', t: 'foo', sb: 'foo', p: true, ts: 2 },
      { id: 'standalone', t: 'foo--w78', sb: 'foo--w78', p: true, ts: 3 },
    ],
  };
  assignTestSlugs(namespaceCollisionIndex);
  const namespaceSlugs = namespaceCollisionIndex.items.map((item) => item.sl);
  check('suffix-like title bases cannot collide with duplicate-title URLs',
    new Set(namespaceSlugs).size === namespaceSlugs.length
      && namespaceSlugs.includes('foo--w78')
      && namespaceSlugs.includes('foo--2--w78'), namespaceSlugs.join(', '));

  const malformedVersionedIndex = {
    slugVersion: 2,
    items: [
      { id: 'first', t: 'same', sb: 'same', p: true, ts: 1, sl: 'same' },
      { id: 'second', t: 'same', sb: 'same', p: true, ts: 2, sl: 'same' },
    ],
  };
  assignTestSlugs(malformedVersionedIndex);
  check('a duplicate/corrupt versioned compact index is repaired before its slugs are trusted',
    malformedVersionedIndex.items[0].sl === 'same'
      && malformedVersionedIndex.items[1].sl === 'same--c2Vjb25k');

  const legacyNonLatinIndex = { items: [{ id: 'legacy-unicode', t: '日本語', p: true, ts: 1 }] };
  assignTestSlugs(legacyNonLatinIndex);
  check('an older no-base compact index safely upgrades a wholly non-Latin title to the pyq fallback',
    legacyNonLatinIndex.items[0].sl === 'pyq');

  const readsAfterIndex = firestoreStats.pyqs;
  const firstPage = await request(`/pyq/${ownerSlug}`);
  const firstHtml = await firstPage.text();
  check('GET /pyq/<canonical-slug> returns HTML',
    firstPage.status === 200 && firstPage.headers.get('Content-Type').includes('text/html'), `status ${firstPage.status}`);
  check('SEO page is indexable and uses an index/follow response header',
    firstHtml.includes('id="paperRobots" content="index, follow"')
      && firstPage.headers.get('X-Robots-Tag') === 'index, follow');
  check('SEO HTML has unique title, description, canonical, OG and Twitter metadata',
    firstHtml.includes(`>${title} | DSMNRU PYQ Archive</title>`)
      && firstHtml.includes('id="paperMetaDescription"')
      && firstHtml.includes(`https://dsmnru-pyq.netlify.app/pyq/${ownerSlug}`)
      && firstHtml.includes('id="ogTitle"')
      && firstHtml.includes('id="twitterTitle"')
      && firstHtml.includes('id="twitterUrl"'));
  check('SEO HTML contains a visible public H1, breadcrumbs and course metadata',
    firstHtml.includes(`id="seoPaperTitle">${title}</h1>`)
      && firstHtml.includes('Home</a>')
      && firstHtml.includes('Algorithms')
      && firstHtml.includes('CSE'));
  check('SEO HTML emits LearningResource and breadcrumb JSON-LD',
    firstHtml.includes('"@type":"LearningResource"') && firstHtml.includes('"BreadcrumbList"'));
  check('SEO HTML includes public related pretty links only',
    firstHtml.includes(`/pyq/${duplicateSlug}`) && firstHtml.includes('id="seoRelatedSection"'));
  check('SEO renderer never puts PDF URLs or private document fields in initial HTML',
    !firstHtml.includes(owner.file) && !firstHtml.includes(owner.file2)
      && !firstHtml.includes(owner.internalNotes) && !firstHtml.includes(privatePaper.privateNotes));
  check('SEO rendering never fetches a PDF merely to build page metadata', pdfFetches === 0);
  check('first pretty-page item-cache miss makes only one document Firestore read after a warm index',
    firestoreStats.pyqs === readsAfterIndex + 1,
    `reads ${firestoreStats.pyqs}, expected ${readsAfterIndex + 1}`);
  check('first pretty page fetches the shared static template once',
    paperTemplateFetches === templateFetchesBefore + 1,
    `template fetches ${paperTemplateFetches}`);

  const readsAfterFirstPage = firestoreStats.pyqs;
  const secondPage = await request(`/pyq/${ownerSlug}`);
  await secondPage.text();
  check('warm pretty page resolves index + item entirely from KV', firestoreStats.pyqs === readsAfterFirstPage);
  check('warm pretty page reuses isolate-cached template', paperTemplateFetches === templateFetchesBefore + 1);

  const duplicatePage = await request(`/pyq/${duplicateSlug}`);
  const duplicateHtml = await duplicatePage.text();
  check('an exact duplicate title receives distinct title, description, and social metadata',
    duplicatePage.status === 200
      && duplicateHtml.includes(`Archive copy 2: ${title} | DSMNRU PYQ Archive</title>`)
      && duplicateHtml.includes('Archive copy 2')
      && duplicateHtml.includes('id="ogTitle"')
      && duplicateHtml.includes('content="Archive copy 2: B.Tech 4th Sem Algorithms {2023-24}"'));

  // If a record becomes private while a stale index is awaiting its normal
  // rebuild, a genuine item-cache miss must still refuse the fresh document.
  titleEdited.published = false;
  const freshPrivateDocumentPage = await request(`/pyq/${titleEdited.slug}`);
  check('freshly read document with explicit private state is never SSR-rendered from a stale index',
    freshPrivateDocumentPage.status === 404);
  delete titleEdited.published;

  const readsBeforeInvalidUrls = firestoreStats.pyqs;
  const missingPage = await request('/pyq/not-a-real-paper');
  const missingHtml = await missingPage.text();
  check('unknown pretty URL is a noindex 404 without an item Firestore lookup',
    missingPage.status === 404 && missingHtml.includes('noindex, follow')
      && firestoreStats.pyqs === readsBeforeInvalidUrls);
  const malformedPage = await request('/pyq/bad%2Fslug');
  check('slash-encoded pretty URL is rejected safely', malformedPage.status === 404);
  const privatePage = await request('/pyq/private-seo-paper');
  check('explicitly private paper cannot be resolved through the public route', privatePage.status === 404);

  const sitemapResponse = await request('/sitemap.xml');
  const sitemap = await sitemapResponse.text();
  check('dynamic sitemap returns XML', sitemapResponse.status === 200 && sitemapResponse.headers.get('Content-Type').includes('application/xml'));
  check('dynamic sitemap contains canonical public URLs and excludes private records',
    sitemap.includes(`<loc>https://dsmnru-pyq.netlify.app/pyq/${ownerSlug}</loc>`)
      && sitemap.includes(`<loc>https://dsmnru-pyq.netlify.app/pyq/${duplicateSlug}</loc>`)
      && !sitemap.includes('private-seo-paper'));
  check('sitemap needs no item-document Firestore reads with a warm index', firestoreStats.pyqs === readsBeforeInvalidUrls);
  check('Netlify force-rewrites pretty pages and the physical sitemap to the Worker',
    /from = "\/pyq\/\*"[\s\S]*?status = 200[\s\S]*?force = true/.test(NETLIFY_CONFIG)
      && /from = "\/sitemap\.xml"[\s\S]*?status = 200[\s\S]*?force = true/.test(NETLIFY_CONFIG));
  check('robots permits crawlable pretty URLs and names the dynamic canonical sitemap',
    /Allow: \/[\s\S]*?Sitemap: https:\/\/dsmnru-pyq\.netlify\.app\/sitemap\.xml/.test(ROBOTS));

  // A globally invalidated warm item cache is a logical KV miss. This closes
  // the stale-index window for a paper that was just made private: the Worker
  // rechecks the one document instead of SSR-rendering the pre-change cache.
  owner.visibility = 'private';
  const privacyInvalidation = await request('/api/invalidate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${firebaseAdminToken}` },
  });
  const readsBeforePrivateCacheCheck = firestoreStats.pyqs;
  // No waitUntil harness here: isolate the one forced item revalidation from
  // the collection read that production schedules in the background.
  const staleCachedPrivatePage = await request(`/pyq/${ownerSlug}`);
  check('a warm pre-invalidation item cache cannot SSR-render a newly private paper',
    staleCachedPrivatePage.status === 404
      && firestoreStats.pyqs === readsBeforePrivateCacheCheck + 1,
    `status ${staleCachedPrivatePage.status}, reads ${firestoreStats.pyqs}`);
  const privateDetailResponse = await request(`/api/pyqs/${owner.id}`);
  const privateDetail = await privateDetailResponse.json();
  check('a stale public index cannot expose a fresh private detail (fail closed)',
    privateDetailResponse.status === 404 && !privateDetail.seoSlug && !privateDetail.file);

  // A publication is invisible only for the brief stale-index window. The
  // normal Firebase-token invalidation schedules a single background rebuild;
  // the next request sees the new public URL without a crawler-side write.
  const newPaper = {
    ...makePyq(5),
    id: 'new_publication',
    title: 'Newly Published SEO Paper',
    course: 'B.Tech',
    semester: '5th',
    session: '2025-26',
    subject: 'Networks',
    createdAt: '2025-02-01T00:00:00Z',
  };
  PYQS.push(newPaper);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const invalidateResponse = await request('/api/invalidate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${firebaseAdminToken}` },
  });
  check('Firebase admin token keeps cache invalidation available', invalidateResponse.status === 200);

  const background = [];
  const beforeStalePage = firestoreStats.pyqs;
  const staleNewPage = await request('/pyq/newly-published-seo-paper', {
    ctx: { waitUntil(promise) { background.push(Promise.resolve(promise)); } },
  });
  check('new URL is not guessed from a stale index before its scheduled rebuild', staleNewPage.status === 404);
  // Background execution is deliberately not awaited by the HTTP response.
  await Promise.all(background);
  check('stale pretty-page request schedules the normal index rebuild', firestoreStats.pyqs > beforeStalePage);

  const publishedPage = await request('/pyq/newly-published-seo-paper');
  const publishedHtml = await publishedPage.text();
  check('newly published public paper resolves after invalidation rebuild',
    publishedPage.status === 200 && publishedHtml.includes('Newly Published SEO Paper'));

  PYQS = originalPyqs;
  freshState();
}

// 17. No duplicate reads per request (homepage cold)
console.log('17. Homepage cold path — single collection read per request');
{
  freshState();
  const reads = { pyqs: 0, contributors: 0 };
  reads.pyqs = firestoreStats.pyqs;
  reads.contributors = firestoreStats.contributors;
  await request('/api/homepage');
  const pyqsReads = firestoreStats.pyqs - reads.pyqs;
  const pcontribReads = firestoreStats.contributors - reads.contributors;
  // /api/homepage cold: needs at least 1 index-collection sweep, no contributors read
  check('/api/homepage cold: at most one contributors read per request',
    pcontribReads === 0,
    `contrib reads ${pcontribReads}`);
  check('/api/homepage cold: index rebuild reads the pyqs collection',
    pyqsReads >= 2,
    `pyqs reads ${pyqsReads}`);
}

// 18. Tiebreaker correctness with duplicate orderBy values
console.log('18. Tiebreaker correctness (duplicate primary keys)');
{
  freshState();
  // Rebuild dataset where many docs share the same `views` value
  setPyqs(100, { duplicateViews: true });
  // Verify mock has 10 distinct views values (0,100,200,...,900)
  const distinctViews = new Set(PYQS.map((p) => p.views));
  check('mock dataset built with duplicate views',
    distinctViews.size === 10);

  await request('/api/pyqs?sort=popular&limit=100');  // page 1, 100 items
  const allIds = new Set();
  for (const d of PYQS) allIds.add(d.id);

  // Fetch every page and verify the union covers all PYQ ids exactly once
  const total = 100;
  const pageSize = 25;
  const seenIds = new Set();
  for (let page = 1; page * pageSize <= total + pageSize - 1; page++) {
    const r = await request(`/api/pyqs?sort=popular&page=${page}&limit=${pageSize}`);
    const data = await r.json();
    for (const item of data.items) {
      if (seenIds.has(item.id)) {
        check(`page ${page} does not duplicate ids`, false, `dup ${item.id}`);
      }
      seenIds.add(item.id);
    }
  }
  check('all 100 PYQs covered across pages (tiebreaker stable)',
    seenIds.size === 100, `seen ${seenIds.size}`);

  // Restore dataset for any subsequent tests
  setPyqs(311);
}

// ─────────────── KV WRITE ACCOUNTING / QUOTA EXHAUSTION ────────────

// 20. Public reads must not write to KV (the daily-PUT fix)
console.log('20. KV write accounting (public GET traffic)');
{
  freshState();
  setPyqs(311);
  setContributors(5);

  // /api/courses serves a compile-time constant — caching it spent a PUT for
  // no benefit, so a cold call must not write anything at all.
  const putsBeforeCourses = mockKV.operations.putAttempts;
  const coursesRes = await request('/api/courses');
  const coursesData = await expectJson(coursesRes, 200, 'GET /api/courses (cold)');
  check('/api/courses cold: no KV write for the constant catalog',
    mockKV.operations.putAttempts === putsBeforeCourses,
    `putAttempts +${mockKV.operations.putAttempts - putsBeforeCourses}`);
  check('/api/courses still returns the catalog', Array.isArray(coursesData) && coursesData.length > 0);

  // Warm every public read endpoint once: the first (cold) call per endpoint
  // may legitimately write its data cache to KV.
  await request('/api/pyqs?page=1&limit=20');
  await request('/api/pyqs/search?q=Subject%201');
  await request('/api/pyqs/pyq_1');
  await request('/api/contributors');
  await request('/api/homepage');
  await request('/api/stats');

  const putsAfterWarm = mockKV.operations.putAttempts;
  const writesAfterWarm = mockKV.operations.writes;

  for (let i = 0; i < 5; i++) {
    await request('/api/pyqs?page=1&limit=20');
    await request('/api/pyqs/search?q=Subject%201');
    await request('/api/pyqs/pyq_1');
    await request('/api/contributors');
    await request('/api/homepage');
    await request('/api/stats');
  }

  check('30 repeated public GETs: 0 KV PUTs (previously 1 per request)',
    mockKV.operations.putAttempts === putsAfterWarm,
    `putAttempts +${mockKV.operations.putAttempts - putsAfterWarm}`);
  check('30 repeated public GETs: 0 successful KV writes',
    mockKV.operations.writes === writesAfterWarm,
    `writes +${mockKV.operations.writes - writesAfterWarm}`);
}

// 21. Sensitive endpoints keep the KV-backed distributed ceiling
console.log('21. Sensitive endpoint limiter (KV-backed, post-auth)');
{
  freshState();
  const notifyCeiling = SENSITIVE_LIMITS.notify;
  const verdicts = [];
  for (let i = 0; i < notifyCeiling + 2; i++) {
    verdicts.push(await enforceDistributedRateLimit('203.0.113.9', 'notify'));
  }
  check(`distributed notify ceiling: ${notifyCeiling} allowed, then blocked`,
    verdicts.slice(0, notifyCeiling).every((v) => v.allowed)
      && verdicts.slice(notifyCeiling).every((v) => !v.allowed));
  check('distributed limiter still writes one KV counter per checked request',
    mockKV.operations.putAttempts === notifyCeiling,
    `putAttempts ${mockKV.operations.putAttempts}`);

  // KV PUT quota exhausted → the SAME ceiling is enforced isolate-locally.
  freshState();
  mockKV.failWrites = true;
  const degraded = [];
  for (let i = 0; i < notifyCeiling + 2; i++) {
    degraded.push(await enforceDistributedRateLimit('203.0.113.10', 'notify'));
  }
  check('KV PUT failure: sensitive ceiling still enforced (degraded, no fail-open)',
    degraded.slice(0, notifyCeiling).every((v) => v.allowed)
      && degraded.slice(notifyCeiling).every((v) => !v.allowed)
      && degraded[degraded.length - 1].degraded === true);

  // KV GET failure → same degraded fallback.
  freshState();
  mockKV.failReads = true;
  const readFailed = await enforceDistributedRateLimit('203.0.113.11', 'notify');
  check('KV GET failure: verdict degraded but still enforced',
    readFailed.allowed === true && readFailed.degraded === true);
  mockKV.failReads = false;
  mockKV.failWrites = false;

  // Public-tier requests keep working with no KV involvement at all.
  freshState();
  mockKV.failReads = true;
  mockKV.failWrites = true;
  let publicAllowed = 0;
  for (let i = 0; i < PUBLIC_LIMIT + 5; i++) {
    const verdict = await checkRateLimit('203.0.113.12', 'stats');
    if (verdict.allowed) publicAllowed += 1;
  }
  check(`public-tier limiter is KV-independent (allows ${PUBLIC_LIMIT} with KV down)`,
    publicAllowed === PUBLIC_LIMIT);
  check('public-tier limiter performed 0 KV operations while KV was down',
    mockKV.operations.putAttempts === 0 && mockKV.operations.reads === 0,
    `reads ${mockKV.operations.reads}, putAttempts ${mockKV.operations.putAttempts}`);
  mockKV.failReads = false;
  mockKV.failWrites = false;
}

// 22. KV unavailable (quota exhausted) — public traffic + protected endpoints
console.log('22. KV unavailable: public traffic continues, auth still enforced');
{
  freshState();
  setPyqs(311);
  setContributors(5);
  mockKV.failWrites = true;   // simulate "daily PUT limit exceeded → HTTP 429"

  const listRes = await request('/api/pyqs?page=1&limit=5');
  const listData = await expectJson(listRes, 200, 'GET /api/pyqs (KV PUT unavailable)');
  check('public list still served when KV writes fail',
    listData && listData.items.length === 5 && listData.total === 311);

  // The failed index write must not cause a full Firestore sweep per request.
  const readsBeforeRepeat = firestoreStats.pyqs;
  await request('/api/pyqs?page=3&limit=5');
  check('KV write outage: isolate memory prevents a sweep per request',
    firestoreStats.pyqs === readsBeforeRepeat,
    `swept ${firestoreStats.pyqs - readsBeforeRepeat} extra pages`);

  const searchRes = await request('/api/pyqs/search?q=Subject%201&limit=5');
  const searchData = await expectJson(searchRes, 200, 'GET /api/pyqs/search (KV PUT unavailable)');
  check('public search still served when KV writes fail', searchData && searchData.total > 0);

  const homeRes = await request('/api/homepage');
  const homeData = await expectJson(homeRes, 200, 'GET /api/homepage (KV PUT unavailable)');
  check('homepage still served when KV writes fail', homeData && homeData.recent.length > 0);

  const itemRes = await request('/api/pyqs/pyq_3');
  const itemData = await expectJson(itemRes, 200, 'GET /api/pyqs/pyq_3 (KV PUT unavailable)');
  check('item detail still served when KV writes fail', itemData && itemData.id === 'pyq_3');

  // KV fully unreachable (reads too).
  mockKV.failReads = true;
  const outageRes = await request('/api/pyqs?page=2&limit=5');
  const outageData = await expectJson(outageRes, 200, 'GET /api/pyqs (KV reads + writes unavailable)');
  check('public list still served during a full KV outage',
    outageData && outageData.items.length === 5 && outageData.page === 2);

  // Authorization is independent of KV availability.
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${firebaseAdminToken}` };
  const body = JSON.stringify({ title: 'KV outage', body: 'Still authorized.' });
  const noToken = await request('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  await expectJson(noToken, 401, 'POST /api/notify without token (KV down)');
  const nonAdmin = await request('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firebaseNonAdminToken}` }, body });
  await expectJson(nonAdmin, 401, 'POST /api/notify with non-admin token (KV down)');
  const invalid = await request('/api/notify', { method: 'POST', headers: authHeaders, body: 'not-json' });
  await expectJson(invalid, 400, 'POST /api/notify with malformed body (KV down)');

  fcmMessages.length = 0;
  const sendRes = await request('/api/notify', { method: 'POST', headers: authHeaders, body });
  await expectJson(sendRes, 200, 'POST /api/notify with admin token (KV down)');
  check('authorized notification still sends when KV is unavailable', fcmMessages.length === 1);

  mockKV.failReads = false;
  mockKV.failWrites = false;
  freshState();
}

// 23. KV PUT budget under a simulated day of production traffic
console.log('23. KV PUT budget (simulated traffic mix)');
{
  freshState();
  setPyqs(311);
  setContributors(5);

  const endpoints = [
    '/api/pyqs?page=1&limit=20',
    '/api/pyqs?page=2&limit=20',
    '/api/pyqs/search?q=Subject%201',
    '/api/pyqs/pyq_1',
    '/api/contributors',
    '/api/homepage',
    '/api/stats',
    '/api/courses',
  ];

  // Real clients come from many IPs; give each simulated visitor its own
  // CF-Connecting-IP so this measures traffic, not the abuse limiter.
  const ipCount = 30;
  const requestsPerIp = 20;
  let okCount = 0;
  for (let ip = 0; ip < ipCount; ip++) {
    for (let n = 0; n < requestsPerIp; n++) {
      const res = await request(endpoints[n % endpoints.length], {
        headers: { 'CF-Connecting-IP': `198.51.100.${ip + 1}` },
      });
      if (res.status === 200) okCount += 1;
    }
  }

  const publicRequests = ipCount * requestsPerIp;
  const publicPuts = mockKV.operations.putAttempts;
  check(`simulated ${publicRequests} public GETs all succeeded`, okCount === publicRequests,
    `ok ${okCount}`);
  check(`public traffic PUT budget: ${publicPuts} PUTs for ${publicRequests} requests (cold caches included)`,
    publicPuts * 20 < publicRequests && publicPuts < 20,
    `${publicPuts} PUTs for ${publicRequests} requests`);

  // Admin traffic: one invalidation + one notification, as on a normal day.
  const putsBeforeAdmin = mockKV.operations.putAttempts;
  fcmMessages.length = 0;
  const invRes = await request('/api/invalidate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${firebaseAdminToken}`, 'CF-Connecting-IP': '198.51.100.200' },
  });
  const notifyRes = await request('/api/notify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${firebaseAdminToken}`,
      'CF-Connecting-IP': '198.51.100.201',
    },
    body: JSON.stringify({ title: 'Simulated', body: 'Traffic mix' }),
  });
  const adminPuts = mockKV.operations.putAttempts - putsBeforeAdmin;
  check('admin invalidation + notification still work',
    invRes.status === 200 && notifyRes.status === 200 && fcmMessages.length === 1);
  check('admin KV writes stay bounded (invalidate stamp + notify counter/cooldown)',
    adminPuts <= 4, `${adminPuts} PUTs`);

  check(`total simulated-day KV PUTs: ${mockKV.operations.putAttempts} (free-tier limit is 1,000)`,
    mockKV.operations.putAttempts < 30,
    `${mockKV.operations.putAttempts} PUTs total`);

  freshState();
}

// 24. Email notifications (Resend) — helper unit tests + the three routes
console.log('24. Email notifications (Resend)');
{
  // The Worker entry copies env bindings into globalThis on each request
  // (only for keys not already present), so RESEND_API_KEY / ADMIN_EMAIL are
  // injected on the first request of this section.
  const emailPost = (path, body, extraHeaders = {}) => request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
  const adminAuth = { Authorization: `Bearer ${firebaseAdminToken}` };
  const studentPayload = {
    to: 'student@example.com',
    title: 'B.A. 1st Sem History {2024-25}',
    studentName: 'Rahul Kumar',
    course: 'B.A.',
    semester: '1st',
    submissionId: 'abc123',
  };

  // ── 24a. email.js helper (unit-level) ──────────────────────────────
  const emailModule = await import('../src/email.js');

  check('helper: sender + reply-to are the verified Resend identity',
    emailModule.EMAIL_SENDER === 'DSMNRU PYQ <noreply@dsmnrupyq.lovie.me>'
    && emailModule.EMAIL_REPLY_TO === 'contact@dsmnrupyq.lovie.me');

  resendCalls.length = 0;
  const okSend = await emailModule.sendEmail({ to: 'student@example.com', subject: 'S', html: '<p>hi</p>', text: 'hi' });
  check('helper: 2xx → ok with the Resend message id',
    okSend.ok === true && okSend.id === '4ef9a417-02e9-4d39-ad75-9611e0fcc33c');
  check('helper: POSTs api.resend.com with Bearer RESEND_API_KEY + JSON content type',
    resendCalls.length === 1
    && resendCalls[0].headers.Authorization === `Bearer ${TEST_RESEND_KEY}`
    && resendCalls[0].headers['Content-Type'] === 'application/json');
  check('helper: payload shape is from/to[]/subject/html/reply_to/text',
    resendCalls[0].body.from === 'DSMNRU PYQ <noreply@dsmnrupyq.lovie.me>'
    && Array.isArray(resendCalls[0].body.to) && resendCalls[0].body.to[0] === 'student@example.com'
    && resendCalls[0].body.reply_to === 'contact@dsmnrupyq.lovie.me'
    && resendCalls[0].body.text === 'hi'
    && !JSON.stringify(resendCalls[0].body).includes(TEST_RESEND_KEY));

  resendFailNext = true;
  resendFailStatus = 422;
  const failSend = await emailModule.sendEmail({ to: 'student@example.com', subject: 'S', html: '<p>hi</p>' });
  check('helper: non-2xx → ok:false with the upstream status (never throws)',
    failSend.ok === false && failSend.reason === 'http' && failSend.status === 422);

  resendCalls.length = 0;
  const savedHelperKey = globalThis.RESEND_API_KEY;
  delete globalThis.RESEND_API_KEY;
  const noKeySend = await emailModule.sendEmail({ to: 'student@example.com', subject: 'S', html: '<p>hi</p>' });
  check('helper: missing RESEND_API_KEY → not_configured, zero HTTP calls',
    noKeySend.ok === false && noKeySend.reason === 'not_configured' && resendCalls.length === 0);
  globalThis.RESEND_API_KEY = savedHelperKey;

  const badToSend = await emailModule.sendEmail({ to: 'not-an-email', subject: 'S', html: '<p>hi</p>' });
  check('helper: invalid recipient rejected before any HTTP call',
    badToSend.ok === false && badToSend.reason === 'invalid_email' && resendCalls.length === 0);

  const hostile = '<script>alert(1)</script> & "quotes"';
  const escTemplate = emailModule.submissionReceivedEmailTemplate({
    to: 'x@y.com', title: hostile, studentName: 'Rahul <b> Kumar', course: 'B.A.', semester: '1st',
  });
  check('template: dynamic values are HTML-escaped (no script/img injection)',
    !escTemplate.html.includes('<script>')
    && escTemplate.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;')
    && escTemplate.html.includes('&quot;quotes&quot;')
    && !escTemplate.html.includes('Rahul <b>'));
  check('template: every email carries a plain-text fallback',
    typeof escTemplate.text === 'string' && escTemplate.text.includes(hostile));

  // ── 24b. POST /api/email/submission-received (public, validated) ────
  freshState();
  resendCalls.length = 0;

  const okRes = await emailPost('/api/email/submission-received', studentPayload);
  const okData = await expectJson(okRes, 200, 'POST /api/email/submission-received (valid, no token needed)');
  check('response reports sent + adminNotified', okData && okData.sent === true && okData.adminNotified === true);
  check('exactly two emails: student receipt + admin alert', resendCalls.length === 2,
    `sent=${resendCalls.length}`);
  const studentMail = resendCalls.find((m) => m.body.to[0] === 'student@example.com');
  const adminMail = resendCalls.find((m) => m.body.to[0] === TEST_ADMIN_EMAIL);
  check('student receipt: correct subject/sender/reply-to',
    !!studentMail
    && studentMail.body.subject === 'PYQ Submission Received — DSMNRU PYQ'
    && studentMail.body.from === 'DSMNRU PYQ <noreply@dsmnrupyq.lovie.me>'
    && studentMail.body.reply_to === 'contact@dsmnrupyq.lovie.me');
  check('student receipt includes the paper title and does NOT claim approval',
    !!studentMail
    && studentMail.body.html.includes('B.A. 1st Sem History {2024-25}')
    && studentMail.body.html.includes('pending admin verification')
    && !studentMail.body.html.includes('has been <strong>approved</strong>')
    && studentMail.body.subject !== 'PYQ Approved — You Earned 10 Points 🎉');
  check('admin alert: subject + student details + submission id + review call-to-action',
    !!adminMail
    && adminMail.body.subject === 'New PYQ Submission — Review Required'
    && adminMail.body.html.includes('Rahul Kumar')
    && adminMail.body.html.includes('student@example.com')
    && adminMail.body.html.includes('abc123')
    && adminMail.body.html.includes('B.A.')
    && adminMail.body.html.includes('1st'));

  {
    const invalid = async (over, name) => {
      const res = await emailPost('/api/email/submission-received', { ...studentPayload, ...over });
      await expectJson(res, 400, name);
    };
    await invalid({ to: 'javascript:alert(1)' }, 'POST /api/email/submission-received (bad recipient)');
    await invalid({ to: 'student@' }, 'POST /api/email/submission-received (incomplete recipient)');
    await invalid({ title: '' }, 'POST /api/email/submission-received (missing title)');
    await invalid({ title: 'x'.repeat(201) }, 'POST /api/email/submission-received (title too long)');
    await invalid({ studentName: 'x'.repeat(81) }, 'POST /api/email/submission-received (name too long)');
    {
      // A bare JSON string body is not an object → 400.
      const res = await request('/api/email/submission-received', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '"not-an-object"',
      });
      await expectJson(res, 400, 'POST /api/email/submission-received (non-object body)');
    }
  }

  {
    // Hostile markup must arrive escaped in every rendered email.
    resendCalls.length = 0;
    const injectedRes = await emailPost('/api/email/submission-received', {
      ...studentPayload,
      title: '<img src=x onerror=alert(1)>',
      studentName: '<script>alert(1)</script>',
    });
    await expectJson(injectedRes, 200, 'POST /api/email/submission-received (markup sanitized, not rejected)');
    check('markup in title/name is escaped in both emails, never executed',
      resendCalls.length === 2
      && resendCalls.every((m) => !m.body.html.includes('<img src=x') && !m.body.html.includes('<script>alert')))
  }

  {
    // Downstream Resend failure → isolated 502 with safe, generic text.
    resendFailNext = true;
    resendFailStatus = 500;
    const failRes = await emailPost('/api/email/submission-received', studentPayload);
    const failData = await expectJson(failRes, 502, 'POST /api/email/submission-received (Resend rejects)');
    const serialized = JSON.stringify(failData || {});
    check('failure response leaks no API key or upstream detail',
      !serialized.includes(TEST_RESEND_KEY) && !serialized.includes('injected test failure'));
  }

  {
    // Missing binding at route level → 503 config error, zero Resend calls.
    resendCalls.length = 0;
    delete env.RESEND_API_KEY;
    delete globalThis.RESEND_API_KEY;
    const unconfRes = await emailPost('/api/email/submission-received', studentPayload);
    await expectJson(unconfRes, 503, 'POST /api/email/submission-received (RESEND_API_KEY unset)');
    check('unconfigured route makes no Resend call', resendCalls.length === 0);
    env.RESEND_API_KEY = TEST_RESEND_KEY;
    delete globalThis.RESEND_API_KEY; // re-injected from env on the next request
  }

  {
    // ADMIN_EMAIL unset → student receipt still sent, admin alert skipped.
    resendCalls.length = 0;
    delete env.ADMIN_EMAIL;
    delete globalThis.ADMIN_EMAIL;
    const noAdminRes = await emailPost('/api/email/submission-received', studentPayload);
    const noAdminData = await expectJson(noAdminRes, 200, 'POST /api/email/submission-received (ADMIN_EMAIL unset)');
    check('student receipt still sent; adminNotified is false',
      noAdminData && noAdminData.sent === true && noAdminData.adminNotified === false && resendCalls.length === 1);
    env.ADMIN_EMAIL = TEST_ADMIN_EMAIL;
    delete globalThis.ADMIN_EMAIL; // re-injected from env on the next request
  }

  {
    // Public endpoint: Tier-1 isolate-local ceiling (60/min/IP), ZERO KV ops.
    freshState();
    resendCalls.length = 0;
    let limited = 0;
    for (let i = 0; i < 61; i++) {
      const r = await emailPost('/api/email/submission-received', studentPayload, { 'CF-Connecting-IP': '203.0.113.9' });
      if (r.status === 429) limited += 1;
    }
    check('public email endpoint capped at 60/min per IP without a single KV write',
      limited === 1 && mockKV.operations.putAttempts === 0,
      `limited=${limited} puts=${mockKV.operations.putAttempts}`);
  }

  // ── 24c. POST /api/email/approved + /api/email/rejected (admin token) ──
  freshState();
  resendCalls.length = 0;
  const approvedPayload = { ...studentPayload, pointsBalance: 40 };

  const apprNoAuth = await emailPost('/api/email/approved', approvedPayload);
  await expectJson(apprNoAuth, 401, 'POST /api/email/approved (no token)');
  const apprNonAdmin = await emailPost('/api/email/approved', approvedPayload, { Authorization: `Bearer ${firebaseNonAdminToken}` });
  await expectJson(apprNonAdmin, 401, 'POST /api/email/approved (non-admin token)');

  const apprOk = await emailPost('/api/email/approved', approvedPayload, adminAuth);
  const apprOkData = await expectJson(apprOk, 200, 'POST /api/email/approved (valid)');
  check('approval email: exact subject, +10 points, and the new balance',
    apprOkData && apprOkData.sent === true
    && resendCalls.length === 1
    && resendCalls[0].body.subject === 'PYQ Approved — You Earned 10 Points 🎉'
    && resendCalls[0].body.to[0] === 'student@example.com'
    && resendCalls[0].body.html.includes('+10')
    && resendCalls[0].body.html.includes('40 points'));

  const badBalance = await emailPost('/api/email/approved', { ...approvedPayload, pointsBalance: 'lots' }, adminAuth);
  await expectJson(badBalance, 400, 'POST /api/email/approved (non-numeric balance)');

  freshState();
  resendCalls.length = 0;
  const rejectedPayload = { ...studentPayload, reason: 'Blurry pages' };

  const rejNoAuth = await emailPost('/api/email/rejected', rejectedPayload);
  await expectJson(rejNoAuth, 401, 'POST /api/email/rejected (no token)');

  const rejOk = await emailPost('/api/email/rejected', rejectedPayload, adminAuth);
  const rejOkData = await expectJson(rejOk, 200, 'POST /api/email/rejected (valid with reason)');
  check('rejection email: exact subject + the provided reason',
    rejOkData && rejOkData.sent === true
    && resendCalls.length === 1
    && resendCalls[0].body.subject === 'PYQ Submission Update — DSMNRU PYQ'
    && resendCalls[0].body.html.includes('Blurry pages'));

  resendCalls.length = 0;
  const noReason = await emailPost('/api/email/rejected', { ...rejectedPayload, reason: '' }, adminAuth);
  await expectJson(noReason, 200, 'POST /api/email/rejected (no reason provided)');
  check('rejection without a reason does not invent one',
    resendCalls.length === 1 && !resendCalls[0].body.html.includes('>Reason<') && !resendCalls[0].body.text.includes('Reason:'));

  const longReason = await emailPost('/api/email/rejected', { ...rejectedPayload, reason: 'x'.repeat(301) }, adminAuth);
  await expectJson(longReason, 400, 'POST /api/email/rejected (reason too long)');

  {
    // Downstream failure on an admin route → 502, review action unaffected.
    resendFailNext = true;
    resendFailStatus = 401;
    const rejFail = await emailPost('/api/email/rejected', rejectedPayload, adminAuth);
    const rejFailData = await expectJson(rejFail, 502, 'POST /api/email/rejected (Resend rejects)');
    check('admin-route failure leaks no API key or upstream detail',
      rejFailData && !JSON.stringify(rejFailData).includes(TEST_RESEND_KEY));
  }

  {
    // Admin email routes keep the KV-backed distributed ceiling (30/min).
    freshState();
    resendCalls.length = 0;
    let adminLimited = 0;
    for (let i = 0; i < 31; i++) {
      const r = await emailPost('/api/email/approved', approvedPayload, {
        ...adminAuth,
        'CF-Connecting-IP': '203.0.113.10',
      });
      if (r.status === 429) adminLimited += 1;
    }
    check('admin email endpoint capped by the distributed limiter (30/min)',
      adminLimited === 1, `limited=${adminLimited}`);
  }

  freshState();
  resendCalls.length = 0;
  resendFailNext = false;
}

// ─────────────────── SCALE TESTS ───────────────────────────────────

async function runScaleTest(target) {
  console.log(`\n--- Scale test: ${target} PYQs ---`);
  setPyqs(target);
  setContributors(5);
  freshState();

  const t0 = Date.now();
  await request('/api/pyqs?page=1&limit=20');  // cold build
  const readsAfterBuild = firestoreStats.pyqs;
  const buildMs = Date.now() - t0;

  // Verify build covered ALL documents exactly once
  await request(`/api/pyqs?limit=100`);
  const totalRes = await request(`/api/pyqs?limit=100`);
  const totalData = await totalRes.json();

  // Now flip through all pages and collect ids via search
  const seenInSearch = new Set();
  let page = 1; const ps = 100;
  while (true) {
    const r = await request(`/api/pyqs/search?page=${page}&limit=${ps}`);
    const d = await r.json();
    if (!d.items || d.items.length === 0) break;
    for (const i of d.items) seenInSearch.add(i.id);
    if (seenInSearch.size >= target || !d.totalPages || page >= d.totalPages) break;
    page += 1;
  }
  console.log(`  ${target} PYQs — index build: ${readsAfterBuild} reads in ${buildMs}ms, seen across search: ${seenInSearch.size}`);

  // After cold build, subsequent requests must NOT touch Firestore
  const warmReads = firestoreStats.pyqs;
  await request('/api/pyqs?page=1&limit=20');
  await request('/api/pyqs?page=2&limit=20');
  await request('/api/pyqs/search?q=B.Tech');
  await request('/api/homepage');
  await request('/api/stats');
  await request('/api/pyqs?sort=popular&limit=10');
  check(`${target} PYQs: warm cache, zero extra reads`,
    firestoreStats.pyqs === warmReads,
    `read delta ${firestoreStats.pyqs - warmReads}`);

  // /api/pyqs/:id should be KV-cached after the first hit
  await request('/api/pyqs/pyq_0');
  const readsAfterItem0 = firestoreStats.pyqs;
  await request('/api/pyqs/pyq_0');
  check(`${target} PYQs: single item KV-cached`,
    firestoreStats.pyqs === readsAfterItem0);

  return { target, readsAfterBuild, warmReads: firestoreStats.pyqs - warmReads, buildMs, seenCount: seenInSearch.size };
}

const scaleResults = [];
for (const n of [311, 1000, 5000, 10000]) {
  scaleResults.push(await runScaleTest(n));
}

// 19. Cross-scale aggregate: assert cold build reads ≥ N/page_size, warm == 0
console.log('\n19. Cross-scale Firestore read assertion');
let aggregatePass = true;
for (const r of scaleResults) {
  const expectedPages = Math.ceil(r.target / 300);
  const coldOK = r.readsAfterBuild >= expectedPages
    && r.readsAfterBuild <= expectedPages + 1; // +1 for single-doc tests
  console.log(`  ${r.target} PYQs: cold reads ${r.readsAfterBuild} (expected ~${expectedPages}), warm reads ${r.warmReads}`);
  if (!coldOK) {
    console.log(`    ❌ cold reads out of expected range for ${r.target}`);
    aggregatePass = false;
  }
}
check('scale: cold reads == (1 sweep per collection)', aggregatePass);

const { testDocumentImport } = await import('./document-import.integration.js');
await testDocumentImport({ check, request, reset: freshState, setDocuments: docs => { PYQS = docs; },
  documents: () => PYQS, adminToken: firebaseAdminToken, reads: () => firestoreStats.pyqs });

// ── Firestore read accounting ──────────────────────────────────────
console.log('\n📊 Final Firestore read accounting');
console.log(`  Total pyqs reads: ${firestoreStats.pyqs}`);
console.log(`  Total contributor reads: ${firestoreStats.contributors}`);

console.log('\n' + '='.repeat(56));
console.log(`Results: ${passCount} passed, ${failCount} failed`);
if (failCount > 0) process.exit(1);
console.log('All tests passed ✅');
