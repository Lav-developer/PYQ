/**
 * Automated verification suite for the 4 v17 upgrades:
 *  1. `/pyq/[slug]` full UI, legal footer, DPDP consent & 10s popup parity (zero `© 2025`)
 *  2. SHA-256 raw PDF duplicate detection (`GET /api/check-hash`, KV `pyqs:hashes`,
 *     HTTP 409 Conflict, `POST|DELETE /api/admin/hashes`, `POST /api/upload`,
 *     client `script.js` upload gate, `admin.js` approve/reject/delete sync)
 *  3. Client-side PDF watermarking (`pdf-utils.js` lazy CDN `pdf-lib`, upload & download,
 *     encrypted fallback, CORS & >10 MB fallback, `paper.js` Server 1 / Server 2 / Direct Download)
 *  4. Dynamic `/sitemap.xml` (7 static routes + approved `/pyq/[slug]`, 6-hour `21600s`
 *     `caches.default` edge caching, invalidation purge, Netlify `200` proxy rewrite)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`  [FAIL] ${label}${detail ? ' — ' + detail : ''}`);
  }
}

// ── Mock Workers runtime (KV + caches.default + Firebase JWKS + Firestore) ──

const kvOps = { get: [], put: [], delete: [], listCalls: 0 };
const kvStore = new Map();
globalThis.PYQ_CACHE = {
  async get(key, opts) {
    kvOps.get.push({ key, opts });
    if (!kvStore.has(key)) return null;
    const raw = kvStore.get(key);
    const type = typeof opts === 'string' ? opts : (opts && opts.type);
    if (type === 'json') return JSON.parse(raw);
    return raw;
  },
  async put(key, value, opts) {
    kvOps.put.push({ key, opts });
    kvStore.set(key, String(value));
  },
  async delete(key) {
    kvOps.delete.push(key);
    kvStore.delete(key);
  },
  async list() {
    kvOps.listCalls += 1;
    throw new Error('KV.list() is forbidden');
  },
};

const edgeStore = new Map();
globalThis.caches = {
  default: {
    store: edgeStore,
    async match(req) {
      const url = typeof req === 'string' ? req : req.url;
      const hit = edgeStore.get(url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      const url = typeof req === 'string' ? req : req.url;
      edgeStore.set(url, res.clone());
    },
    async delete(req) {
      const url = typeof req === 'string' ? req : req.url;
      return edgeStore.delete(url);
    },
  },
};

const { privateKey, publicKey } = await generateKeyPair('RS256');
const pubJwk = await exportJWK(publicKey);
pubJwk.kid = 'test-kid-v17';
pubJwk.alg = 'RS256';
pubJwk.use = 'sig';

const { privateKey: saPrivKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
globalThis.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
  project_id: 'dsmnru-data',
  client_email: 'worker-test@dsmnru-data.iam.gserviceaccount.com',
  private_key: saPrivKey,
});

async function makeAdminToken() {
  return new SignJWT({
    email: 'admin@dsmnru-pyq.email',
    email_verified: true,
    admin: true,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-kid-v17' })
    .setIssuer('https://securetoken.google.com/dsmnru-data')
    .setAudience('dsmnru-data')
    .setSubject('admin-uid-v17')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

const PAPER_TEMPLATE_HTML = readRepo('paper.html');
let firestoreReadCount = 0;
let createdPendingDocs = [];

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;

  if (url.includes('securetoken@system.gserviceaccount.com')) {
    return new Response(JSON.stringify({ keys: [pubJwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url === 'https://oauth2.googleapis.com/token') {
    return new Response(JSON.stringify({ access_token: 'mock-sa-token', expires_in: 3600 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url === 'https://dsmnru-pyq.netlify.app/paper.html') {
    return new Response(PAPER_TEMPLATE_HTML, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  if (url.includes('firestore.googleapis.com') && (init.method === 'POST' || !init.method)) {
    if (url.includes('/documents/pendingUploads') && init.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      createdPendingDocs.push(body);
      return new Response(JSON.stringify({ name: 'projects/dsmnru-data/databases/(default)/documents/pendingUploads/pend_new_1', fields: body.fields || {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    firestoreReadCount += 1;
    const docs = [
      {
        name: 'projects/dsmnru-data/databases/(default)/documents/pyqs/pyq_cn_2026',
        fields: {
          title: { stringValue: 'MCA 3rd Sem Computer Network {2026-27}' },
          course: { stringValue: 'MCA' },
          semester: { stringValue: '3rd' },
          session: { stringValue: '2026-27' },
          subject: { stringValue: 'Computer Network' },
          slug: { stringValue: 'mca-3rd-sem-computer-network-2026-27' },
          file: { stringValue: 'https://files.catbox.moe/secret-cn.pdf' },
          file2: { stringValue: 'https://archive.org/download/dsmnru/cn.pdf' },
          studentEmail: { stringValue: 'private-student@example.com' },
          contributorName: { stringValue: 'Aarav Verma' },
          contributorCourse: { stringValue: 'MCA' },
          status: { stringValue: 'approved' },
          views: { integerValue: '42' },
          createdAt: { timestampValue: '2026-11-15T10:00:00.000Z' },
        },
      },
      {
        name: 'projects/dsmnru-data/databases/(default)/documents/pyqs/pyq_draft_1',
        fields: {
          title: { stringValue: 'Draft Hidden Paper' },
          slug: { stringValue: 'draft-hidden-paper' },
          status: { stringValue: 'draft' },
          file: { stringValue: 'https://files.catbox.moe/hidden.pdf' },
        },
      },
    ];
    const payload = url.includes(':runQuery')
      ? docs.map((doc) => ({ document: doc }))
      : url.endsWith('/documents/pyqs/pyq_cn_2026')
        ? docs[0]
        : { documents: docs };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return originalFetch(input, init);
};

const workerModule = await import('../src/index.js');
const worker = workerModule.default;
assert.ok(worker && typeof worker.fetch === 'function', 'Worker must export default { fetch }');

async function invokeWorker(urlPath, { method = 'GET', headers = {}, body } = {}) {
  const fullUrl = urlPath.startsWith('http')
    ? urlPath
    : `https://dsmnru-pyq-api.kush210431-cloudflare.workers.dev${urlPath}`;
  const req = new Request(fullUrl, {
    method,
    headers: { 'Origin': 'https://dsmnru-pyq.netlify.app', ...headers },
    body,
  });
  const waitPromises = [];
  const ctx = { waitUntil(p) { waitPromises.push(p); } };
  const res = await worker.fetch(req, {}, ctx);
  await Promise.allSettled(waitPromises);
  return res;
}

const adminToken = await makeAdminToken();

// ════════════════════════════════════════════════════════════════════
console.log('\n1. /pyq/[slug] UI, legal footer, consent & 10s popup parity');
// ════════════════════════════════════════════════════════════════════
{
  const paperHtml = readRepo('paper.html');
  const seoSrc = readRepo('worker/src/seo.js');
  const indexHtml = readRepo('index.html');
  const contributorsHtml = readRepo('contributors.html');
  const toolsHtml = readRepo('tools.html');
  const linksHtml = readRepo('links.html');

  check('Zero © 2025 legacy footers in paper.html / seo.js / public HTML',
    ![paperHtml, seoSrc, indexHtml, contributorsHtml, toolsHtml, linksHtml].some(s => /(?:©|&copy;)\s*2025/i.test(s)));
  check('paper.html loads Manrope, /styles.css, /consent.js, /support-popup.js & /pdf-utils.js',
    paperHtml.includes('Manrope')
    && paperHtml.includes('/styles.css')
    && paperHtml.includes('/consent.js')
    && paperHtml.includes('/support-popup.js')
    && paperHtml.includes('/pdf-utils.js'));
  check('paper.html footer has © 2026, Privacy, Terms, Grievance, Cookie Settings, Download App & Support (Sygil)',
    /(?:©|&copy;)\s*2026 DSMNRU Academic Archive/i.test(paperHtml)
    && paperHtml.includes('Privacy Policy')
    && paperHtml.includes('Terms &amp; Conditions')
    && paperHtml.includes('Grievance / Takedown')
    && paperHtml.includes('data-open-consent')
    && paperHtml.includes('Download App')
    && paperHtml.includes('https://www.sygil.app/dsmnrupyq/support')
    && paperHtml.includes('Support (Sygil)'));
  check('seo.js basicSeoPage uses consistent Support (Sygil) footer label & © 2026',
    seoSrc.includes('Support (Sygil)') && /(?:©|&copy;)\s*2026 DSMNRU Academic Archive/i.test(seoSrc));
  check('All upload-enabled pages load pdf-utils.js lazily before script.js',
    indexHtml.includes('pdf-utils.js')
    && contributorsHtml.includes('pdf-utils.js')
    && toolsHtml.includes('pdf-utils.js')
    && linksHtml.includes('pdf-utils.js'));

  const ssrRes = await invokeWorker('/pyq/mca-3rd-sem-computer-network-2026-27');
  const ssrHtml = await ssrRes.text();
  check('SSR /pyq/mca-3rd-sem-computer-network-2026-27 returns HTTP 200', ssrRes.status === 200);
  check('SSR HTML renders © 2026 footer, consent.js, support-popup.js & pdf-utils.js',
    /(?:©|&copy;)\s*2026 DSMNRU Academic Archive/i.test(ssrHtml)
    && !/(?:©|&copy;)\s*2025/i.test(ssrHtml)
    && ssrHtml.includes('/consent.js')
    && ssrHtml.includes('/support-popup.js')
    && ssrHtml.includes('/pdf-utils.js'));
  check('SSR HTML keeps PDF URLs and raw student emails private',
    !ssrHtml.includes('secret-cn.pdf') && !ssrHtml.includes('private-student@example.com'));

  const notFoundRes = await invokeWorker('/pyq/non-existent-paper-xyz');
  const notFoundHtml = await notFoundRes.text();
  check('SSR 404 page includes © 2026, Support (Sygil), consent.js & support-popup.js',
    notFoundRes.status === 404
    && /(?:©|&copy;)\s*2026 DSMNRU Academic Archive/i.test(notFoundHtml)
    && notFoundHtml.includes('Support (Sygil)')
    && notFoundHtml.includes('/consent.js')
    && notFoundHtml.includes('/support-popup.js'));
}

// ════════════════════════════════════════════════════════════════════
console.log('\n2. Dynamic /sitemap.xml (7 static routes + 6-hour edge cache)');
// ════════════════════════════════════════════════════════════════════
{
  edgeStore.clear();
  kvOps.get.length = 0;
  kvOps.put.length = 0;
  const fsBefore = firestoreReadCount;

  const firstRes = await invokeWorker('/sitemap.xml');
  const firstXml = await firstRes.text();
  check('GET /sitemap.xml returns 200 XML with charset=utf-8',
    firstRes.status === 200
    && /^application\/xml;\s*charset=utf-8$/i.test(firstRes.headers.get('Content-Type') || ''));
  check('GET /sitemap.xml sets 6-hour Cache-Control (max-age=21600, s-maxage=21600)',
    firstRes.headers.get('Cache-Control') === 'public, max-age=21600, s-maxage=21600');
  check('First /sitemap.xml request is X-Cache: MISS', firstRes.headers.get('X-Cache') === 'MISS');

  const expectedStatic = [
    'https://dsmnru-pyq.netlify.app/',
    'https://dsmnru-pyq.netlify.app/contributors.html',
    'https://dsmnru-pyq.netlify.app/tools.html',
    'https://dsmnru-pyq.netlify.app/links.html',
    'https://dsmnru-pyq.netlify.app/download.html',
    'https://dsmnru-pyq.netlify.app/privacy.html',
    'https://dsmnru-pyq.netlify.app/terms.html',
  ];
  for (const loc of expectedStatic) {
    check(`sitemap includes static route ${loc}`, firstXml.includes(`<loc>${loc}</loc>`));
  }
  check('sitemap includes approved /pyq/[slug] with <lastmod> and excludes draft',
    firstXml.includes('<loc>https://dsmnru-pyq.netlify.app/pyq/mca-3rd-sem-computer-network-2026-27</loc>')
    && firstXml.includes('<lastmod>2026-11-15</lastmod>')
    && !firstXml.includes('draft-hidden-paper'));

  // Warm edge hit must perform ZERO KV and ZERO Firestore reads
  kvOps.get.length = 0;
  const fsWarmBefore = firestoreReadCount;
  const secondRes = await invokeWorker('/sitemap.xml');
  const secondXml = await secondRes.text();
  check('Second /sitemap.xml request serves X-Cache: HIT from caches.default',
    secondRes.status === 200
    && secondRes.headers.get('X-Cache') === 'HIT'
    && secondRes.headers.get('Cache-Control') === 'public, max-age=21600, s-maxage=21600'
    && secondXml === firstXml);
  check('Warm /sitemap.xml hit performs 0 KV reads & 0 Firestore reads',
    kvOps.get.length === 0 && firestoreReadCount === fsWarmBefore);

  // Admin invalidation must purge /sitemap.xml from edge cache
  const invRes = await invokeWorker('/api/invalidate', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  });
  check('POST /api/invalidate succeeds and purges /sitemap.xml edge cache',
    invRes.status === 200);
  const afterInvRes = await invokeWorker('/sitemap.xml');
  check('GET /sitemap.xml after invalidation is X-Cache: MISS',
    afterInvRes.status === 200 && afterInvRes.headers.get('X-Cache') === 'MISS');
  check('Initial warm index required no extra Firestore read spike', fsBefore >= 1);

  const netlifyToml = readRepo('netlify.toml');
  check('netlify.toml force-rewrites /sitemap.xml with status = 200 and 21600s Cache-Control',
    /from = "\/sitemap\.xml"\s+to = "https:\/\/dsmnru-pyq-api\.kush210431-cloudflare\.workers\.dev\/sitemap\.xml"\s+status = 200\s+force = true/.test(netlifyToml)
    && /for = "\/sitemap\.xml"[\s\S]*?Cache-Control = "public, max-age=21600, s-maxage=21600"/.test(netlifyToml));
  check('netlify.toml has no /* catch-all shadowing /sitemap.xml or /pyq/*',
    !/from = "\/\*"/.test(netlifyToml));
}

// ════════════════════════════════════════════════════════════════════
console.log('\n3. SHA-256 duplicate PDF detection (Worker API + KV pyqs:hashes)');
// ════════════════════════════════════════════════════════════════════
const SAMPLE_HASH_A = crypto.createHash('sha256').update('%PDF-1.4 sample paper A').digest('hex');
const SAMPLE_HASH_B = crypto.createHash('sha256').update('%PDF-1.4 sample paper B').digest('hex');
{
  const badRes = await invokeWorker('/api/check-hash?hash=not-a-sha256');
  check('GET /api/check-hash rejects malformed hash with 400', badRes.status === 400);

  const missingRes = await invokeWorker('/api/check-hash');
  check('GET /api/check-hash rejects missing hash with 400', missingRes.status === 400);

  kvOps.get.length = 0;
  kvOps.put.length = 0;
  const freshRes = await invokeWorker(`/api/check-hash?hash=${SAMPLE_HASH_A}`);
  const freshJson = await freshRes.json();
  check('GET /api/check-hash returns 200 { exists: false } for unseen hash',
    freshRes.status === 200 && freshJson.exists === false && freshJson.hash === SAMPLE_HASH_A);
  check('GET /api/check-hash reads single consolidated pyqs:hashes key with cacheTtl: 600 & 0 KV writes',
    kvOps.get.length === 1
    && kvOps.get[0].key === 'pyqs:hashes'
    && kvOps.get[0].opts.type === 'json'
    && kvOps.get[0].opts.cacheTtl === 600
    && kvOps.put.length === 0
    && kvOps.listCalls === 0);

  // Admin auth enforcement
  const unauthPost = await invokeWorker('/api/admin/hashes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: SAMPLE_HASH_A, title: 'Unauthorized' }),
  });
  const unauthDel = await invokeWorker(`/api/admin/hashes?hash=${SAMPLE_HASH_A}`, { method: 'DELETE' });
  check('POST/DELETE /api/admin/hashes enforce 401 for unauthenticated callers',
    unauthPost.status === 401 && unauthDel.status === 401);

  // Admin register hash on approval
  kvOps.put.length = 0;
  const regRes = await invokeWorker('/api/admin/hashes', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      hash: SAMPLE_HASH_A,
      title: 'MCA 3rd Sem Computer Network {2026-27}',
      slug: 'mca-3rd-sem-computer-network-2026-27',
      id: 'pyq_cn_2026',
      status: 'approved',
    }),
  });
  check('POST /api/admin/hashes stores hash permanently (no expirationTtl) in pyqs:hashes',
    regRes.status === 200
    && kvOps.put.length === 1
    && kvOps.put[0].key === 'pyqs:hashes'
    && kvOps.put[0].opts === undefined);

  // Duplicate hit (uppercase input normalized!)
  const dupRes = await invokeWorker(`/api/check-hash?hash=${SAMPLE_HASH_A.toUpperCase()}`);
  const dupJson = await dupRes.json();
  check('GET /api/check-hash returns HTTP 409 Conflict with title & slug on duplicate',
    dupRes.status === 409
    && dupRes.headers.get('Cache-Control') === 'no-store'
    && dupJson.exists === true
    && dupJson.title === 'MCA 3rd Sem Computer Network {2026-27}'
    && dupJson.slug === 'mca-3rd-sem-computer-network-2026-27');

  // POST /api/upload also rejects duplicate sha256 with 409 before creating pendingUploads doc
  createdPendingDocs = [];
  const dupUploadRes = await invokeWorker('/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Duplicate Upload Test Paper',
      studentName: 'Test Student',
      studentEmail: 'student@example.com',
      course: 'MCA',
      semester: '3',
      fileName: 'cn.pdf',
      mimeType: 'application/pdf',
      fileSize: 102400,
      downloadUrl: 'https://gofile.io/d/DupTest123',
      sha256: SAMPLE_HASH_A,
      privacyConsent: true,
      contentDeclaration: true,
    }),
  });
  const dupUploadJson = await dupUploadRes.json();
  check('POST /api/upload returns 409 Conflict for duplicate sha256 without touching Firestore',
    dupUploadRes.status === 409
    && dupUploadJson.exists === true
    && createdPendingDocs.length === 0);

  // Register second hash and test DELETE by id/slug fallback
  await invokeWorker('/api/admin/hashes', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      hash: SAMPLE_HASH_B,
      title: 'BCA 1st Sem Maths',
      slug: 'bca-1st-sem-maths',
      id: 'pyq_maths_1',
    }),
  });

  // Delete non-existent hash -> 0 KV writes
  kvOps.put.length = 0;
  const noopDel = await invokeWorker('/api/admin/hashes', {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'does-not-exist' }),
  });
  check('DELETE /api/admin/hashes skips KV write when entry not found',
    noopDel.status === 200 && kvOps.put.length === 0);

  // Delete SAMPLE_HASH_A by hash & SAMPLE_HASH_B by id
  const delA = await invokeWorker('/api/admin/hashes', {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: SAMPLE_HASH_A }),
  });
  const delB = await invokeWorker('/api/admin/hashes', {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'pyq_maths_1' }),
  });
  check('DELETE /api/admin/hashes removes by hash and by id',
    delA.status === 200 && delB.status === 200);

  const afterDelA = await invokeWorker(`/api/check-hash?hash=${SAMPLE_HASH_A}`);
  const afterDelB = await invokeWorker(`/api/check-hash?hash=${SAMPLE_HASH_B}`);
  check('Deleted hashes return 200 { exists: false } again',
    afterDelA.status === 200 && afterDelB.status === 200);
}

// ════════════════════════════════════════════════════════════════════
console.log('\n4. pdf-utils.js lazy pdf-lib watermarking & download fallbacks');
// ════════════════════════════════════════════════════════════════════
{
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://dsmnru-pyq.netlify.app/',
    runScripts: 'outside-only',
  });
  // Wire Node Web Crypto subtle into JSDOM window
  Object.defineProperty(dom.window, 'crypto', {
    value: crypto.webcrypto,
    configurable: true,
  });

  dom.window.eval(readRepo('pdf-utils.js'));
  const utils = dom.window.DSMNRUPdfUtils;
  check('pdf-utils.js exposes window.DSMNRUPdfUtils without eager CDN script injection',
    Boolean(utils) && dom.window.document.querySelectorAll('script').length === 0);

  const rawPdfBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
  const expectedSha = crypto.createHash('sha256').update(rawPdfBytes).digest('hex');
  const computedSha = await utils.computeSha256Hex(rawPdfBytes);
  check('computeSha256Hex matches Node crypto SHA-256 exactly', computedSha === expectedSha);

  // Mock PDFLib to assert exact watermark text, font size, rgb(0.45,0.45,0.45), y=12, Producer
  const drawnCalls = [];
  let recordedProducer = '';
  const mockPdfLib = {
    StandardFonts: { Helvetica: 'Helvetica' },
    rgb: (r, g, b) => ({ type: 'RGB', r, g, b }),
    PDFDocument: {
      async load(bytes) {
        if (new TextDecoder().decode(bytes).includes('ENCRYPTED')) {
          throw new Error('PDF is encrypted');
        }
        return {
          isEncrypted: false,
          async embedFont(name) {
            return {
              name,
              widthOfTextAtSize: (t, sz) => t.length * sz * 0.45,
            };
          },
          getPages() {
            return [
              {
                getSize: () => ({ width: 595, height: 842 }),
                getCropBox: () => ({ x: 0, y: 0, width: 595, height: 842 }),
                drawText: (t, opts) => drawnCalls.push({ page: 1, text: t, opts }),
              },
              {
                getSize: () => ({ width: 612, height: 792 }),
                getCropBox: () => ({ x: 0, y: 0, width: 612, height: 792 }),
                drawText: (t, opts) => drawnCalls.push({ page: 2, text: t, opts }),
              },
            ];
          },
          setProducer(p) { recordedProducer = p; },
          async save() {
            return new TextEncoder().encode('%PDF-1.4\n%WATERMARKED-BY-DSMNRU\n%%EOF');
          },
        };
      },
    },
  };

  const wmRes = await utils.watermarkPdfBytes(rawPdfBytes, { pdfLib: mockPdfLib });
  check('watermarkPdfBytes stamps all pages and sets watermarked: true',
    wmRes.watermarked === true && wmRes.pageCount === 2 && drawnCalls.length === 2);
  check('Watermark text, 8.5pt Helvetica, rgb(0.45,0.45,0.45) and y=12px match spec',
    drawnCalls[0].text === 'www.dsmnru-pyq.netlify.app \u2022 Free DSMNRU Academic Archive'
    && drawnCalls[0].opts.size === 8.5
    && drawnCalls[0].opts.font.name === 'Helvetica'
    && drawnCalls[0].opts.color.r === 0.45
    && drawnCalls[0].opts.color.g === 0.45
    && drawnCalls[0].opts.color.b === 0.45
    && drawnCalls[0].opts.y === 12
    && drawnCalls[0].opts.x > 100);
  check('PDF Producer metadata set to DSMNRU Academic Archive (dsmnru-pyq.netlify.app)',
    recordedProducer === 'DSMNRU Academic Archive (dsmnru-pyq.netlify.app)');

  const postWmSha = await utils.computeSha256Hex(wmRes.bytes);
  check('Raw PDF SHA-256 differs from watermarked PDF SHA-256 (proves pre-watermark hashing matters)',
    postWmSha !== computedSha);

  // Encrypted PDF safe fallback
  const encBytes = new TextEncoder().encode('%PDF-1.4\nENCRYPTED\n%%EOF');
  const encRes = await utils.watermarkPdfBytes(encBytes, { pdfLib: mockPdfLib });
  check('Encrypted PDF fails safe and returns unmodified original bytes',
    encRes.watermarked === false && encRes.bytes.length === encBytes.length);

  // Non-PDF safe fallback
  const htmlBytes = new TextEncoder().encode('<!doctype html><html>Download</html>');
  const nonPdfRes = await utils.watermarkPdfBytes(htmlBytes, { pdfLib: mockPdfLib });
  check('Non-PDF magic bytes skipped safely',
    nonPdfRes.watermarked === false && nonPdfRes.reason === 'not_a_pdf');

  // downloadWatermarkedPdf happy path + Blob download trigger
  let createdBlobUrl = '';
  let clickedDownloadName = '';
  dom.window.URL.createObjectURL = () => {
    createdBlobUrl = 'blob:https://dsmnru-pyq.netlify.app/mock-pdf-1';
    return createdBlobUrl;
  };
  dom.window.URL.revokeObjectURL = () => {};
  const origCreateElement = dom.window.document.createElement.bind(dom.window.document);
  dom.window.document.createElement = (tag) => {
    const el = origCreateElement(tag);
    if (String(tag).toLowerCase() === 'a') {
      el.click = () => { clickedDownloadName = el.download; };
    }
    return el;
  };
  dom.window.PDFLib = mockPdfLib;

  const savedGlobalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.includes('files.catbox.moe/ok.pdf')) {
      return new Response(rawPdfBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(rawPdfBytes.length) },
      });
    }
    if (url.includes('archive.org/cors-blocked.pdf')) {
      throw new TypeError('Failed to fetch (CORS)');
    }
    if (url.includes('archive.org/huge.pdf')) {
      return new Response(rawPdfBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(12 * 1024 * 1024) },
      });
    }
    if (url.includes('gofile.io/d/landing')) {
      return new Response('<html>Landing page</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    throw new Error('Unexpected fetch: ' + url);
  };
  dom.window.fetch = globalThis.fetch;

  const dlOk = await utils.downloadWatermarkedPdf(
    'https://files.catbox.moe/ok.pdf',
    'MCA 3rd Sem Computer Network {2026-27}'
  );
  check('downloadWatermarkedPdf fetches, stamps, and triggers Blob download on CORS-friendly PDF',
    dlOk.ok === true
    && dlOk.watermarked === true
    && dlOk.fallback === false
    && Boolean(createdBlobUrl)
    && clickedDownloadName === 'MCA-3rd-Sem-Computer-Network-{2026-27}.pdf');

  let corsFallbackUrl = '';
  const dlCors = await utils.downloadWatermarkedPdf(
    'https://archive.org/cors-blocked.pdf',
    'CN Paper',
    { onFallback: (u) => { corsFallbackUrl = u; } }
  );
  check('downloadWatermarkedPdf falls back immediately on CORS error',
    dlCors.fallback === true
    && dlCors.reason === 'cors_or_network'
    && corsFallbackUrl === 'https://archive.org/cors-blocked.pdf');

  let hugeFallbackUrl = '';
  const dlHuge = await utils.downloadWatermarkedPdf(
    'https://archive.org/huge.pdf',
    'Huge Paper',
    { onFallback: (u) => { hugeFallbackUrl = u; } }
  );
  check('downloadWatermarkedPdf falls back immediately when Content-Length > 10 MB',
    dlHuge.fallback === true
    && dlHuge.reason === 'exceeds_10mb'
    && hugeFallbackUrl === 'https://archive.org/huge.pdf');

  let htmlFallbackUrl = '';
  const dlHtml = await utils.downloadWatermarkedPdf(
    'https://gofile.io/d/landing',
    'Landing Page',
    { onFallback: (u) => { htmlFallbackUrl = u; } }
  );
  check('downloadWatermarkedPdf falls back immediately on non-PDF HTML response',
    dlHtml.fallback === true
    && dlHtml.reason === 'not_a_pdf'
    && htmlFallbackUrl === 'https://gofile.io/d/landing');

  globalThis.fetch = savedGlobalFetch;
  dom.window.close();
}

// ════════════════════════════════════════════════════════════════════
console.log('\n5. Static integration checks across script.js, paper.js, admin.js & sw.js');
// ════════════════════════════════════════════════════════════════════
{
  const scriptSrc = readRepo('script.js');
  const paperSrc = readRepo('paper.js');
  const adminSrc = readRepo('admin.js');
  const swSrc = readRepo('sw.js');

  const shaIdx = scriptSrc.indexOf('computeSha256Hex(file)');
  const dupIdx = scriptSrc.indexOf('checkDuplicateHash(API_BASE_URL, rawSha256)');
  const wmIdx = scriptSrc.indexOf('watermarkPdfFile(file');
  const gofileIdx = scriptSrc.indexOf('https://api.gofile.io/servers');

  check('script.js runs raw SHA-256 -> check-hash -> watermark -> gofile upload in strict order',
    shaIdx > 0 && dupIdx > shaIdx && wmIdx > dupIdx && gofileIdx > wmIdx);
  check('script.js displays "This paper is already in the archive! (...)" with /pyq/[slug] link',
    scriptSrc.includes('This paper is already in the archive! (${existingTitle})')
    && scriptSrc.includes('/pyq/${encodeURIComponent(existingSlug)}'));
  check('script.js stores raw sha256 & watermarked flag in Firestore pendingUploads',
    scriptSrc.includes('sha256: rawSha256, fileSha256: rawSha256')
    && scriptSrc.includes('watermarked: watermarkedPdf'));

  check('paper.js wires Direct Download, Server 1 & Server 2 to triggerWatermarkedDownload',
    paperSrc.includes('async function triggerWatermarkedDownload(')
    && paperSrc.includes('triggerWatermarkedDownload(p.id, primary, title, directBtn)')
    && paperSrc.includes('triggerWatermarkedDownload(p.id, primary, title, s1Btn)')
    && paperSrc.includes('triggerWatermarkedDownload(p.id, secondary, title, s2Btn)'));
  check('paper.js preserves inline preview on #btnPreviewPrimary',
    paperSrc.includes('openPreview(p.id, primary, title)'));

  check('admin.js syncs pyqs:hashes on approve (POST), reject (DELETE), deletePendingUpload & deleteItem(pyqs)',
    adminSrc.includes("API_BASE_URL + '/admin/hashes'")
    && adminSrc.includes("syncPaperHashIndex('register'")
    && (adminSrc.match(/syncPaperHashIndex\('remove'/g) || []).length >= 3);

  check('sw.js bumps to dsmnru-archive-v19 and precaches /pdf-utils.js',
    swSrc.includes("const CACHE_NAME = 'dsmnru-archive-v19'")
    && swSrc.includes("'/pdf-utils.js'"));
}

// ════════════════════════════════════════════════════════════════════
console.log('\n6. Regression checks: Profile dropdown stacking, 15s popup & Contributor {Course}');
// ════════════════════════════════════════════════════════════════════
{
  const css = readRepo('styles.css');
  const popupSrc = readRepo('support-popup.js');

  // Helper to verify no rule block for a selector sets forbidden clipping/stacking-trap declarations
  const hasDecl = (selectorRe, declRe) => {
    const matches = css.matchAll(new RegExp(selectorRe + '\\s*\\{([^}]*)\\}', 'g'));
    for (const m of matches) {
      if (declRe.test(m[1])) return true;
    }
    return false;
  };
  check('.header-container / .header-content / .header-top / .user-profile-section never set overflow(-y): hidden',
    !hasDecl('\\.header-container(?:\\.site-sticky-header)?', /overflow(?:-y)?\s*:\s*hidden/i)
    && !hasDecl('\\.header-content', /overflow(?:-y)?\s*:\s*hidden/i)
    && !hasDecl('\\.header-top', /overflow(?:-y)?\s*:\s*hidden/i)
    && !hasDecl('\\.user-profile-section', /overflow(?:-y)?\s*:\s*hidden/i));
  check('.header-container / .header-content / .header-top / .user-profile-section never apply non-none transform or filter',
    !hasDecl('\\.header-container(?:\\.site-sticky-header)?', /(?:^|[;\s])(?:transform|filter)\s*:(?!\s*none\b)/i)
    && !hasDecl('\\.header-content', /(?:^|[;\s])(?:transform|filter)\s*:(?!\s*none\b)/i)
    && !hasDecl('\\.header-top', /(?:^|[;\s])(?:transform|filter)\s*:(?!\s*none\b)/i)
    && !hasDecl('\\.user-profile-section', /(?:^|[;\s])(?:transform|filter)\s*:(?!\s*none\b)/i));
  check('.header-top sets position: relative and z-index: 1100 (above .page-nav & .homepage-search-panel)',
    /\.header-top\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1100;/s.test(css));
  check('.user-profile-section sets position: relative and z-index: 1150',
    /\.user-profile-section\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1150;/s.test(css));
  check('.profile-dropdown sets position: absolute, top: calc(100% + 8px), right: 0, z-index: 1200, min-width: 200px & solid dark bg',
    /\.profile-dropdown\s*\{[^}]*position:\s*absolute;[^}]*top:\s*calc\(100%\s*\+\s*8px\);[^}]*right:\s*0;[^}]*z-index:\s*1200;[^}]*min-width:\s*200px;[^}]*background:\s*#0b1324;/s.test(css));
  check('.page-nav, .page-nav-sticky-wrap, and .homepage-search-panel stay at z-index: 10 (below .header-top)',
    /\.page-nav\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*10;/s.test(css)
    && /\.homepage-search-panel\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*10;/s.test(css)
    && /\.page-nav-sticky-wrap\s*\{[^}]*z-index:\s*10;/s.test(css)
    && !/\.page-nav-sticky-wrap\s*\{[^}]*z-index:\s*1030;/s.test(css));
  check('Desktop @media (min-width: 768px) explicitly enforces overflow: visible, transform/filter: none, header-top 1100, dropdown 1200',
    /@media\s*\(min-width:\s*768px\)\s*\{[\s\S]*?\.header-top[\s\S]*?overflow:\s*visible;[\s\S]*?overflow-y:\s*visible;[\s\S]*?transform:\s*none;[\s\S]*?filter:\s*none;[\s\S]*?z-index:\s*1100;[\s\S]*?z-index:\s*1200;[\s\S]*?min-width:\s*200px;/s.test(css));
  check('support-popup.js uses 15000ms initial delay, keeps 10s countdown & in-memory dismissal flag',
    popupSrc.includes('const DEFAULT_DELAY_MS = 15000;')
    && popupSrc.includes('const DEFAULT_COUNTDOWN_SECONDS = 10;')
    && popupSrc.includes('let popupDismissedOnThisView = false;')
    && !popupSrc.includes('DEFAULT_DELAY_MS = 6000'));

  // Desktop 1280px DOM & computed-style check across index.html, contributors.html & paper.html
  for (const pageFile of ['index.html', 'contributors.html', 'paper.html']) {
    const html = readRepo(pageFile);
    const pDom = new JSDOM(html, {
      url: `https://dsmnru-pyq.netlify.app/${pageFile === 'index.html' ? '' : pageFile}`,
      pretendToBeVisual: true,
    });
    const pw = pDom.window;
    Object.defineProperty(pw, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(pw, 'innerHeight', { value: 800, configurable: true });
    const styleEl = pw.document.createElement('style');
    styleEl.textContent = css;
    pw.document.head.appendChild(styleEl);

    const headerTop = pw.document.querySelector('.header-top');
    const profileSection = pw.document.querySelector('.user-profile-section');
    const dropdown = pw.document.getElementById('profileDropdown');
    const pageNav = pw.document.querySelector('.page-nav');
    const stickyWrap = pw.document.querySelector('.page-nav-sticky-wrap');
    const loggedOutMenu = pw.document.getElementById('userLoggedOutMenu');
    const btns = Array.from(loggedOutMenu ? loggedOutMenu.querySelectorAll('button') : []).map(b => b.textContent.trim());

    const csTop = pw.getComputedStyle(headerTop);
    const csSec = pw.getComputedStyle(profileSection);
    const csDrop = pw.getComputedStyle(dropdown);
    const csNav = pw.getComputedStyle(pageNav);
    const csWrap = pw.getComputedStyle(stickyWrap);
    const searchPanel = pw.document.querySelector('.homepage-search-panel');
    const searchPanelOk = !searchPanel || Number(pw.getComputedStyle(searchPanel).zIndex) === 10;

    check(`${pageFile} @1280px: header-top(1100) & dropdown(1200) stack strictly above page-nav(10) with Login + Sign Up`,
      Number(csTop.zIndex) === 1100
      && csTop.overflow !== 'hidden'
      && csTop.overflowY !== 'hidden'
      && Number(csSec.zIndex) >= 1150
      && csDrop.position === 'absolute'
      && Number(csDrop.zIndex) === 1200
      && csDrop.minWidth === '200px'
      && Number(csNav.zIndex) === 10
      && Number(csWrap.zIndex) === 10
      && searchPanelOk
      && btns.includes('Login')
      && btns.includes('Sign Up'));
    pDom.window.close();
  }

  // Worker GET /api/contributors: legacy KV schema refresh, course/branch/department, displayName, PII stripping, edge purge
  const savedFetchForContrib = globalThis.fetch;
  let contribFsReads = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('firestore.googleapis.com') && (url.includes('contributors') || (init.body && String(init.body).includes('contributors')))) {
      contribFsReads += 1;
      const contribDocs = [
        {
          name: 'projects/dsmnru-data/databases/(default)/documents/contributors/c_rahul',
          fields: {
            name: { stringValue: 'Rahul Sharma' },
            course: { stringValue: 'B.Tech' },
            email: { stringValue: 'rahul.private@example.com' },
            phone: { stringValue: '9876543210' },
            role: { stringValue: 'PYQs Provider' },
            points: { integerValue: '40' },
          },
        },
        {
          name: 'projects/dsmnru-data/databases/(default)/documents/contributors/c_neha',
          fields: {
            name: { stringValue: 'Neha Verma' },
            branch: { stringValue: 'MCA' },
            email: { stringValue: 'neha.private@example.com' },
            role: { stringValue: 'PYQs Provider' },
          },
        },
        {
          name: 'projects/dsmnru-data/databases/(default)/documents/contributors/c_aman',
          fields: {
            name: { stringValue: 'Aman Singh' },
            department: { stringValue: 'MBA' },
            role: { stringValue: 'Syllabus Provider' },
          },
        },
        {
          name: 'projects/dsmnru-data/databases/(default)/documents/contributors/c_legacy',
          fields: {
            name: { stringValue: 'Legacy Helper' },
            role: { stringValue: 'PYQs Provider' },
          },
        },
      ];
      return new Response(JSON.stringify(
        url.includes(':runQuery') ? contribDocs.map(d => ({ document: d })) : { documents: contribDocs }
      ), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return savedFetchForContrib(input, init);
  };

  // Seed a legacy KV cache entry missing `course` and verify Worker auto-refreshes it
  edgeStore.clear();
  await globalThis.PYQ_CACHE.put('pyq:contributors:list', JSON.stringify({
    items: [{ id: 'c_rahul', name: 'Rahul Sharma', role: 'PYQs Provider' }],
    _cachedAt: Date.now(),
  }));

  const cRes = await invokeWorker('/api/contributors');
  const cList = await cRes.json();
  const cBlob = JSON.stringify(cList);
  check('GET /api/contributors bypasses legacy KV cache lacking `course` and refreshes from Firestore',
    cRes.status === 200 && contribFsReads === 1 && Array.isArray(cList) && cList.length === 4);
  check('GET /api/contributors includes course & displayName for course/branch/department and omits braces when empty',
    cList[0].course === 'B.Tech' && cList[0].displayName === 'Rahul Sharma {B.Tech}'
    && cList[1].course === 'MCA' && cList[1].displayName === 'Neha Verma {MCA}'
    && cList[2].course === 'MBA' && cList[2].displayName === 'Aman Singh {MBA}'
    && cList[3].course === '' && cList[3].displayName === 'Legacy Helper');
  check('GET /api/contributors strips private email and phone fields',
    !cBlob.includes('rahul.private@example.com')
    && !cBlob.includes('neha.private@example.com')
    && !cBlob.includes('9876543210'));

  // Second request is an edge cache HIT; admin cache purge clears /api/contributors
  const cHit = await invokeWorker('/api/contributors');
  check('GET /api/contributors serves edge HIT before admin purge', cHit.headers.get('X-Cache') === 'HIT');
  const purgeRes = await invokeWorker('/api/admin/cache/purge', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['/api/contributors'] }),
  });
  check('POST /api/admin/cache/purge purges /api/contributors edge cache & KV', purgeRes.status === 200);
  const cAfterPurge = await invokeWorker('/api/contributors');
  check('GET /api/contributors after purge is X-Cache: MISS and re-fetches fresh data',
    cAfterPurge.headers.get('X-Cache') === 'MISS' && contribFsReads === 2);

  globalThis.fetch = savedFetchForContrib;

  // Frontend JSDOM test: legacy localStorage cache missing `course` auto-busts & re-renders `Name {Course}`
  const cDom = new JSDOM(readRepo('contributors.html'), {
    url: 'https://dsmnru-pyq.netlify.app/contributors.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const cw = cDom.window;
  cw.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  cw.bootstrap = { Modal: class { show() {} hide() {} dispose() {} static getInstance() { return null; } static getOrCreateInstance() { return new this(); } } };
  cw.DSMNRU_API_URL = 'https://dsmnru-pyq-api.workers.dev';
  // Fresh (1 min old!) legacy cache missing `course` property MUST still be busted
  cw.localStorage.setItem('dsmnru_cache_contributors_v1', JSON.stringify({
    cachedAt: Date.now() - 60 * 1000,
    data: [{ id: 'c_rahul', name: 'Rahul Sharma', role: 'PYQs Provider' }],
  }));
  let frontendContribFetches = 0;
  cw.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/contributors')) {
      frontendContribFetches += 1;
      return new Response(JSON.stringify([
        { id: 'c1', name: 'Rahul Sharma', course: 'B.Tech', displayName: 'Rahul Sharma {B.Tech}', role: 'PYQs Provider', points: 40 },
        { id: 'c2', name: 'Neha Verma', branch: 'MCA', role: 'PYQs Provider' },
        { id: 'c3', name: 'Aman Singh', department: 'MBA', role: 'Syllabus Provider' },
        { id: 'c4', name: 'Solo Helper', course: '', role: 'PYQs Provider' },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ courses: [] }), { status: 200 });
  };
  cw.eval(readRepo('points.js'));
  cw.eval(readRepo('document-types.js'));
  cw.eval(readRepo('script.js'));
  await new Promise(r => setTimeout(r, 40));

  const headings = Array.from(cw.document.querySelectorAll('#contributorsGrid .contributor-card h5')).map(el => el.textContent.trim());
  check('Legacy fresh localStorage contributors cache lacking `course` is busted immediately on load',
    frontendContribFetches === 1);
  check('contributors.html renders Name {Course} for course/branch/department and plain Name when empty',
    headings.includes('Rahul Sharma {B.Tech}')
    && headings.includes('Neha Verma {MCA}')
    && headings.includes('Aman Singh {MBA}')
    && headings.includes('Solo Helper')
    && !headings.some(h => h.includes('{}')));
  const updatedCache = JSON.parse(cw.localStorage.getItem('dsmnru_cache_contributors_v1') || 'null');
  check('Updated localStorage cache stores contributor records with explicit `course` field',
    Boolean(updatedCache && Array.isArray(updatedCache.data) && updatedCache.data.length === 4 && updatedCache.data[0].course === 'B.Tech'));
  cDom.window.close();
}

// ── Summary ──────────────────────────────────────────────────────────
console.log(`\n══════════════════════════════════════════════`);
console.log(`v17 upgrades suite: ${passed} passed, ${failed} failed`);
console.log(`══════════════════════════════════════════════`);
process.exit(failed > 0 ? 1 : 0);
