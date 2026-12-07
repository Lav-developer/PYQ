/**
 * End-to-end automated contributor list workflow test suite.
 *
 * Verifies:
 *  1. Shared parsing / formatting helpers (`Name {Course}`, fallback `Name` without `{}`).
 *  2. Cloudflare Worker `POST /api/contributors/auto-register` & `GET /api/contributors`:
 *     - Admin-only authentication (401 without token or non-admin token).
 *     - Email normalization (`.trim().toLowerCase()`) & deduplication (including legacy mixed-case emails & 409 race).
 *     - Legacy contributor preservation.
 *     - Optional safe update filling ONLY missing `course` on duplicate email.
 *     - DPDP compliance: ZERO raw emails, phones, or UIDs in public or response payloads (cache MISS & HIT).
 *     - KV contributors cache invalidation on add/update.
 *  3. Admin Panel (`admin.html` + `points.js` + `admin.js`):
 *     - Reject / pending NEVER adds a contributor.
 *     - Approve auto-registers via Worker primary path and shows exact toast + status feedback.
 *     - Duplicate approval skips duplicate and shows exact toast + status feedback.
 *     - Offline Worker falls back seamlessly to email-deduplicated Firestore sync (including missing-course fill).
 *     - Optional manual add form supports course + private email deduplication; edit preserves private email.
 *  4. Public `contributors.html` rendering (`contributors.html` + `points.js` + `script.js`):
 *     - Displays `Name {Course}` and plain `Name` without empty `{}` braces.
 *     - Never renders raw email addresses even if injected into payload.
 *
 * Run: cd worker && npm run test:contributors
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT, exportJWK } from 'jose';

import {
  sanitizeContributorCourse,
  parseContributorIdentity,
  formatContributorDisplayName,
  contributorInitials,
  validateAutoRegisterContributorPayload,
  sanitizePublicContributor,
} from '../src/validation.js';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ' — ' + detail : ''}`);
  }
}

function toFsFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'id' || v === undefined) continue;
    if (v === null) fields[k] = { nullValue: null };
    else if (typeof v === 'boolean') fields[k] = { booleanValue: v };
    else if (typeof v === 'number') fields[k] = { integerValue: String(Math.trunc(v)) };
    else fields[k] = { stringValue: String(v) };
  }
  return fields;
}

function fromFsFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!v || typeof v !== 'object') continue;
    if ('stringValue' in v) out[k] = v.stringValue;
    else if ('integerValue' in v) out[k] = Number(v.integerValue);
    else if ('doubleValue' in v) out[k] = Number(v.doubleValue);
    else if ('booleanValue' in v) out[k] = Boolean(v.booleanValue);
    else if ('nullValue' in v) out[k] = null;
  }
  return out;
}

function makeFsDoc(col, id, data) {
  return {
    name: `projects/dsmnru-data/databases/(default)/documents/${col}/${id}`,
    fields: toFsFields(data),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n🏅 Automated Contributor List Workflow Suite\n');

// ── 1. Backend & frontend parsing / formatting helpers ──────────────────
console.log('1. Parsing, formatting & DPDP sanitization helpers');
{
  check('formatContributorDisplayName: Name + Course → Rahul Sharma {B.Tech}',
    formatContributorDisplayName('Rahul Sharma', 'B.Tech') === 'Rahul Sharma {B.Tech}');
  check('formatContributorDisplayName: Name + B.A. → Priya Verma {B.A.}',
    formatContributorDisplayName('Priya Verma', 'B.A.') === 'Priya Verma {B.A.}');
  check('formatContributorDisplayName: missing course omits empty {} braces',
    formatContributorDisplayName('Aarav', '') === 'Aarav' && formatContributorDisplayName('Aarav', '   ') === 'Aarav');
  check('parseContributorIdentity: legacy "Neha Singh {M.Sc.}" parsed without double-bracing',
    (() => {
      const p = parseContributorIdentity('Neha Singh {M.Sc.}', '');
      const p2 = parseContributorIdentity('Neha Singh {M.Sc.}', 'M.Sc.');
      return p.name === 'Neha Singh' && p.course === 'M.Sc.' && p.formattedName === 'Neha Singh {M.Sc.}'
        && p2.formattedName === 'Neha Singh {M.Sc.}';
    })());
  check('sanitizeContributorCourse strips stray braces & rejects inline emails',
    sanitizeContributorCourse('{B.Com}') === 'B.Com'
    && sanitizeContributorCourse('leak@example.com') === '');
  check('contributorInitials derives initials from base name only (ignores {Course})',
    contributorInitials('Rahul Sharma {B.Tech}') === 'RS');

  const valNoCourse = validateAutoRegisterContributorPayload({
    name: '  Sanya Gupta ',
    email: '  SANYA.GUPTA@GMAIL.COM ',
    course: '',
    studentCourse: 'General', // auto-filled placeholder when user leaves course blank
  });
  check('validateAutoRegisterContributorPayload normalizes email & ignores "General" fallback placeholder',
    valNoCourse.ok
    && valNoCourse.value.email === 'sanya.gupta@gmail.com'
    && valNoCourse.value.course === ''
    && valNoCourse.value.formattedName === 'Sanya Gupta');

  const sanitized = sanitizePublicContributor({
    id: 'c1',
    name: 'Rahul Sharma',
    course: 'B.Tech',
    email: 'rahul.sharma@gmail.com',
    studentEmail: 'rahul.sharma@gmail.com',
    phone: '9999988888',
    uid: 'uid_secret_1',
    role: 'PYQs Provider',
    points: 30,
    approvedCount: 3,
    source: 'auto-approval',
  });
  const blob = JSON.stringify(sanitized);
  check('sanitizePublicContributor emits name, course, formattedName, points, contributions',
    sanitized.name === 'Rahul Sharma'
    && sanitized.course === 'B.Tech'
    && sanitized.formattedName === 'Rahul Sharma {B.Tech}'
    && sanitized.points === 30
    && sanitized.contributions === 3);
  check('sanitizePublicContributor strictly strips email, studentEmail, phone, uid, source',
    !blob.includes('rahul.sharma@gmail.com')
    && !blob.includes('9999988888')
    && !blob.includes('uid_secret_1')
    && !('email' in sanitized)
    && !('source' in sanitized));

  // Verify points.js matches backend behavior
  const pointsSrc = readFileSync(path.join(ROOT, 'points.js'), 'utf8');
  const pDom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  pDom.window.eval(pointsSrc);
  const P = pDom.window.DSMNRUPoints;
  check('points.js formatContributorName handles with/without course & legacy braces',
    P.formatContributorName('Priya Verma', 'B.A.') === 'Priya Verma {B.A.}'
    && P.formatContributorName('Legacy Dev', '') === 'Legacy Dev'
    && P.formatContributorName('Legacy Dev {MCA}', '') === 'Legacy Dev {MCA}');
  check('points.js extractSubmissionCourse ignores empty or "General" placeholder',
    P.extractSubmissionCourse({ course: ' B.Tech ', studentCourse: 'General' }) === 'B.Tech'
    && P.extractSubmissionCourse({ course: '', studentCourse: 'General' }) === ''
    && P.extractSubmissionCourse({ course: '', studentCourse: 'MBA' }) === 'MBA');
  const pubP = P.toPublicContributor({
    id: 'c2',
    name: 'Priya Verma',
    course: 'B.A.',
    email: 'priya@example.com',
    points: 20,
    contributions: 2,
  });
  check('points.js toPublicContributor formats & never exposes email',
    pubP.formattedName === 'Priya Verma {B.A.}' && !('email' in pubP) && !JSON.stringify(pubP).includes('@'));
}

// ── 2. Cloudflare Worker backend integration ────────────────────────────
console.log('\n2. Worker POST /api/contributors/auto-register & GET /api/contributors');
{
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  const pemBody = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n');
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----\n`;
  const testJwk = await exportJWK(keyPair.publicKey);
  testJwk.kid = 'contrib-test-kid';
  testJwk.alg = 'RS256';
  testJwk.use = 'sig';

  const adminToken = await new SignJWT({ email: 'admin@dsmnrupyq.lovie.me', admin: true, email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: testJwk.kid })
    .setIssuer('https://securetoken.google.com/dsmnru-data')
    .setAudience('dsmnru-data')
    .setSubject('uid_admin_1')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(keyPair.privateKey);

  const nonAdminToken = await new SignJWT({ email: 'student@example.com', admin: false, email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: testJwk.kid })
    .setIssuer('https://securetoken.google.com/dsmnru-data')
    .setAudience('dsmnru-data')
    .setSubject('uid_student_1')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(keyPair.privateKey);

  // In-memory Firestore store pre-seeded with legacy contributors
  const fsContributors = new Map([
    ['legacy_1', { name: 'Aarav', avatar: 'A', role: 'PYQs Provider' }],
    ['legacy_2', { name: 'Kiran {B.Sc.}', avatar: 'K', role: 'PYQs Provider' }],
    ['legacy_3', { name: 'Meera', email: 'Meera@Gmail.com', course: '', avatar: 'M', role: 'PYQs Provider', points: 10 }],
  ]);
  let simulateRaceConflictOnce = false;
  let kvDeletes = [];
  const mockKv = new Map();
  let kvPuts = 0;

  const PYQ_CACHE = {
    async get(k, opts) {
      const val = mockKv.get(k);
      if (val === undefined) return null;
      return opts && opts.type === 'json' ? JSON.parse(val) : val;
    },
    async put(k, v) { kvPuts++; mockKv.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { kvDeletes.push(k); mockKv.delete(k); },
  };
  globalThis.caches = {
    default: {
      async match() { return undefined; },
      async put() {},
      async delete() { return true; },
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init.method || 'GET').toUpperCase();

    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [testJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
      });
    }
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-sa-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith(':runQuery') && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      const sq = body.structuredQuery || {};
      const col = sq.from && sq.from[0] && sq.from[0].collectionId;
      if (col === 'contributors') {
        let entries = Array.from(fsContributors.entries());
        const ff = sq.where && sq.where.fieldFilter;
        if (ff && ff.field && ff.op === 'EQUAL') {
          const fieldName = ff.field.fieldPath;
          const target = ff.value && ff.value.stringValue;
          entries = entries.filter(([, d]) => d[fieldName] === target);
        }
        if (sq.orderBy && sq.orderBy.some((o) => o.field.fieldPath === 'name')) {
          entries.sort((a, b) => String(a[1].name || '').localeCompare(String(b[1].name || '')));
        }
        if (sq.limit) entries = entries.slice(0, sq.limit);
        const rows = entries.length
          ? entries.map(([id, d]) => ({ document: makeFsDoc('contributors', id, d) }))
          : [{ readTime: new Date().toISOString() }];
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify([{ readTime: new Date().toISOString() }]), { status: 200 });
    }
    const docMatch = url.match(/\/documents\/contributors\/([^/?]+)/);
    if (docMatch && method === 'GET') {
      const id = decodeURIComponent(docMatch[1]);
      if (!fsContributors.has(id)) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify(makeFsDoc('contributors', id, fsContributors.get(id))), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (docMatch && method === 'PATCH') {
      const id = decodeURIComponent(docMatch[1]);
      if (!fsContributors.has(id)) return new Response('{}', { status: 404 });
      const parsed = fromFsFields(JSON.parse(init.body || '{}').fields);
      const updated = { ...fsContributors.get(id), ...parsed };
      fsContributors.set(id, updated);
      return new Response(JSON.stringify(makeFsDoc('contributors', id, updated)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/documents/contributors') && method === 'POST') {
      const u = new URL(url);
      const docId = u.searchParams.get('documentId') || ('auto_' + (fsContributors.size + 1));
      if (simulateRaceConflictOnce) {
        simulateRaceConflictOnce = false;
        fsContributors.set(docId, {
          name: 'Race Student',
          email: 'race@example.com',
          course: 'MCA',
          avatar: 'RS',
          role: 'PYQs Provider',
        });
        return new Response(JSON.stringify({ error: { code: 409, status: 'ALREADY_EXISTS' } }), { status: 409 });
      }
      if (fsContributors.has(docId)) {
        return new Response(JSON.stringify({ error: { code: 409, status: 'ALREADY_EXISTS' } }), { status: 409 });
      }
      const parsed = fromFsFields(JSON.parse(init.body || '{}').fields);
      fsContributors.set(docId, parsed);
      return new Response(JSON.stringify(makeFsDoc('contributors', docId, parsed)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const workerMod = await import('../src/index.js');
    const worker = workerMod.default;
    const env = {
      PYQ_CACHE,
      FIREBASE_PROJECT_ID: 'dsmnru-data',
      FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        type: 'service_account',
        project_id: 'dsmnru-data',
        private_key_id: 'kid-1',
        private_key: privateKeyPem,
        client_email: 'sa@dsmnru-data.iam.gserviceaccount.com',
        client_id: '123',
      }),
      ALLOWED_ORIGINS: 'https://dsmnru-pyq.email,https://dsmnru-pyq.netlify.app',
    };
    const ctx = { waitUntil() {} };
    const call = (pathStr, { method = 'GET', token = '', body, ip = '203.0.113.55' } = {}) => {
      const headers = new Headers({
        Origin: 'https://dsmnru-pyq.email',
        'CF-Connecting-IP': ip,
      });
      if (token) headers.set('Authorization', `Bearer ${token}`);
      if (body !== undefined) headers.set('Content-Type', 'application/json');
      return worker.fetch(
        new Request(`https://api.test${pathStr}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }),
        env,
        ctx
      );
    };

    // Auth checks
    const kvPutsBefore = kvPuts;
    const rUnauth = await call('/api/contributors/auto-register', {
      method: 'POST',
      body: { name: 'Hacker', email: 'h@example.com', course: 'B.Tech' },
    });
    check('POST /api/contributors/auto-register rejects missing token with 401', rUnauth.status === 401);
    check('unauthenticated auto-register causes 0 KV writes', kvPuts === kvPutsBefore);

    const rNonAdmin = await call('/api/contributors/auto-register', {
      method: 'POST',
      token: nonAdminToken,
      body: { name: 'Student', email: 's@example.com', course: 'B.Tech' },
    });
    check('POST /api/contributors/auto-register rejects non-admin token with 401', rNonAdmin.status === 401);

    const rBadEmail = await call('/api/contributors/auto-register', {
      method: 'POST',
      token: adminToken,
      body: { name: 'No Email', email: 'not-an-email', course: 'B.Tech' },
    });
    check('POST /api/contributors/auto-register rejects invalid email with 400', rBadEmail.status === 400);

    // Seed KV cache to confirm invalidation works on add
    await PYQ_CACHE.put('pyq:contributors:list', JSON.stringify({ items: [{ id: 'stale', name: 'Stale' }] }));
    kvDeletes = [];

    // New contributor on approval
    const rAdd = await call('/api/contributors/auto-register', {
      method: 'POST',
      token: adminToken,
      body: {
        name: '  Rahul Sharma ',
        email: '  Rahul.Sharma@Gmail.com ',
        course: ' B.Tech ',
        points: 10,
        submissionId: 'sub_101',
      },
    });
    const addBody = await rAdd.json();
    check('first approval creates contributor (201, action=added)',
      rAdd.status === 201 && addBody.status === 'ok' && addBody.action === 'added' && addBody.duplicate === false);
    check('formattedName is "Rahul Sharma {B.Tech}" & status message matches',
      addBody.contributor.formattedName === 'Rahul Sharma {B.Tech}'
      && addBody.message === 'PYQ Approved & Contributor added (Rahul Sharma {B.Tech})');
    check('response payload NEVER exposes raw email address',
      !JSON.stringify(addBody).toLowerCase().includes('rahul.sharma@gmail.com'));
    check('backend stored normalized email strictly server-side',
      fsContributors.get('contrib_rahul_sharma_gmail_com')?.email === 'rahul.sharma@gmail.com');
    check('KV contributors cache invalidated on new contributor',
      kvDeletes.some((k) => k.includes('contributors')));
    check('all 3 legacy contributors preserved untouched',
      fsContributors.has('legacy_1') && fsContributors.has('legacy_2') && fsContributors.has('legacy_3') && fsContributors.size === 4);

    // Duplicate approval with different case & different course — MUST NOT duplicate or overwrite course!
    kvDeletes = [];
    const rDup = await call('/api/contributors/auto-register', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'Rahul S.',
        email: 'RAHUL.SHARMA@GMAIL.COM',
        course: 'MBA',
        points: 20,
        submissionId: 'sub_102',
      },
    });
    const dupBody = await rDup.json();
    check('duplicate email returns 200, action=skipped, duplicate=true',
      rDup.status === 200 && dupBody.action === 'skipped' && dupBody.duplicate === true && dupBody.courseFilled === false);
    check('duplicate status message matches exact wording',
      dupBody.message === 'PYQ Approved (Contributor already exists — skipped duplicate)');
    check('no duplicate record created & existing course kept as B.Tech',
      fsContributors.size === 4 && fsContributors.get('contrib_rahul_sharma_gmail_com').course === 'B.Tech');
    check('existing duplicate does not trigger unnecessary KV delete', kvDeletes.length === 0);

    // Legacy mixed-case email with EMPTY course → deduplicate + fill missing course only
    kvDeletes = [];
    const rFill = await call('/api/contributors/auto-register', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'Meera Kumari',
        email: 'meera@gmail.com',
        course: 'B.A.',
        submissionId: 'sub_103',
      },
    });
    const fillBody = await rFill.json();
    check('legacy mixed-case email deduplicated (no duplicate created)',
      rFill.status === 200 && fillBody.duplicate === true && fsContributors.size === 4);
    check('missing course safely filled on existing legacy contributor (name preserved)',
      fillBody.action === 'updated_course' && fillBody.courseFilled === true
      && fsContributors.get('legacy_3').course === 'B.A.'
      && fsContributors.get('legacy_3').name === 'Meera'
      && fillBody.contributor.formattedName === 'Meera {B.A.}');
    check('KV contributors cache invalidated when missing course filled',
      kvDeletes.some((k) => k.includes('contributors')));

    // Concurrent 409 conflict race handled gracefully
    simulateRaceConflictOnce = true;
    const rRace = await call('/api/contributors/auto-register', {
      method: 'POST',
      token: adminToken,
      body: { name: 'Race Student', email: 'race@example.com', course: 'MCA' },
    });
    const raceBody = await rRace.json();
    check('concurrent 409 conflict resolves cleanly as duplicate skipped (200)',
      rRace.status === 200 && raceBody.duplicate === true && raceBody.action === 'skipped');

    // Public GET /api/contributors — cache MISS and cache HIT
    const rPubMiss = await call('/api/contributors');
    const pubMiss = await rPubMiss.json();
    const pubMissText = JSON.stringify(pubMiss).toLowerCase();
    check('GET /api/contributors (MISS) returns all 5 contributors (legacy + auto)',
      rPubMiss.status === 200 && Array.isArray(pubMiss) && pubMiss.length === 5, `got ${pubMiss.length}`);
    check('GET /api/contributors formats Name {Course} and plain Name without {}',
      pubMiss.some((c) => c.formattedName === 'Aarav' && c.course === '')
      && pubMiss.some((c) => c.formattedName === 'Kiran {B.Sc.}' && c.name === 'Kiran' && c.course === 'B.Sc.')
      && pubMiss.some((c) => c.formattedName === 'Meera {B.A.}')
      && pubMiss.some((c) => c.formattedName === 'Rahul Sharma {B.Tech}')
      && !pubMissText.includes('{}'));
    check('GET /api/contributors (MISS) NEVER exposes any raw email address',
      !pubMissText.includes('@') && pubMiss.every((c) => !('email' in c)));

    const rPubHit = await call('/api/contributors');
    const pubHit = await rPubHit.json();
    check('GET /api/contributors (HIT) serves sanitized data with ZERO emails',
      rPubHit.status === 200 && pubHit.length === 5 && !JSON.stringify(pubHit).includes('@'));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ── 3. Admin Panel end-to-end (reject, approve via Worker, approve via Firestore fallback, manual fallback) ──
console.log('\n3. Admin Panel approveSubmission / rejectSubmission / manual fallback');
{
  const adminHtml = readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const docTypesJs = readFileSync(path.join(ROOT, 'document-types.js'), 'utf8');
  const pointsJs = readFileSync(path.join(ROOT, 'points.js'), 'utf8');
  const adminJs = readFileSync(path.join(ROOT, 'admin.js'), 'utf8');

  const store = {
    pyqs: {},
    users: {},
    feedback: {},
    reward_accounts: {},
    point_transactions: {},
    contributors: {
      legacy_dev: { name: 'Old Hero', avatar: 'OH', role: 'PYQs Provider' },
      legacy_nocourse: { name: 'Vikram', email: 'vikram@example.com', course: '', avatar: 'V', role: 'PYQs Provider' },
    },
    pendingUploads: {
      sub_reject: {
        title: 'Bad Paper',
        studentName: 'Rejected User',
        studentEmail: 'rejected@example.com',
        course: 'B.Tech',
        status: 'pending',
      },
      sub_pending: {
        title: 'Still Waiting',
        studentName: 'Pending User',
        studentEmail: 'pending@example.com',
        course: 'B.Com',
        status: 'pending',
      },
      sub_priya_1: {
        title: 'History 2025',
        studentName: 'Priya Verma',
        studentEmail: 'Priya.Verma@Gmail.com',
        course: 'B.A.',
        status: 'pending',
      },
      sub_priya_2: {
        title: 'Political Science 2025',
        studentName: 'Priya Verma',
        studentEmail: 'PRIYA.VERMA@GMAIL.COM',
        course: 'M.A.',
        status: 'pending',
      },
      sub_ananya_1: {
        title: 'Accounting 2025',
        studentName: 'Ananya Rao',
        studentEmail: 'ananya.rao@example.com',
        course: 'B.Com',
        status: 'pending',
      },
      sub_ananya_2: {
        title: 'Tax Law 2025',
        studentName: 'Ananya Rao',
        studentEmail: ' ANANYA.RAO@EXAMPLE.COM ',
        course: 'MBA',
        status: 'pending',
      },
      sub_vikram: {
        title: 'DBMS 2025',
        studentName: 'Vikram Singh',
        studentEmail: 'vikram@example.com',
        course: 'B.Tech',
        status: 'pending',
      },
    },
  };

  const snap = (id, data) => ({ id, exists: !!data, data: () => (data ? { ...data } : undefined) });
  const docRef = (c, id) => ({
    id,
    async get() { return snap(id, store[c] && store[c][id]); },
    async set(d, o) {
      store[c] = store[c] || {};
      store[c][id] = o && o.merge ? { ...store[c][id], ...d } : { ...d };
    },
    async update(p) { store[c][id] = { ...store[c][id], ...p }; },
    async delete() { delete store[c][id]; },
  });
  const queryApi = (c, filters, limitN) => ({
    where(f, op, v) { return queryApi(c, [...filters, { f, op, v }], limitN); },
    orderBy() { return this; },
    limit(n) { return queryApi(c, filters, n); },
    async get() {
      let ids = Object.keys(store[c] || {});
      filters.forEach((flt) => { ids = ids.filter((id) => (store[c][id] || {})[flt.f] === flt.v); });
      if (limitN) ids = ids.slice(0, limitN);
      return { docs: ids.map((id) => snap(id, store[c][id])), empty: ids.length === 0 };
    },
  });
  const db = {
    enablePersistence: () => Promise.resolve(),
    collection: (c) => Object.assign({
      doc: (id) => docRef(c, id),
      async add(d) {
        const id = 'manual_' + Object.keys(store[c] || {}).length;
        store[c] = store[c] || {};
        store[c][id] = { ...d };
        return { id };
      },
    }, queryApi(c, [], null)),
    async runTransaction(fn) {
      return fn({ get: (r) => r.get(), set: (r, d, o) => r.set(d, o), update: (r, p) => r.update(p), delete: (r) => r.delete() });
    },
    batch: () => ({ set() {}, update() {}, delete() {}, commit: () => Promise.resolve() }),
  };

  const authListeners = [];
  const adminUser = {
    uid: 'admin_uid',
    email: 'admin@dsmnrupyq.lovie.me',
    getIdToken: async () => 'mock-admin-jwt',
    getIdTokenResult: async () => ({ claims: { admin: true } }),
  };
  const authMock = {
    currentUser: adminUser,
    onAuthStateChanged(cb) { authListeners.push(cb); return () => {}; },
    signOut: async () => {},
  };

  const dom = new JSDOM(adminHtml, { url: 'http://localhost:8000/admin.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
  window.scrollTo = () => {};
  window.Papa = { parse: () => ({ data: [] }), unparse: () => '' };
  window.bootstrap = { Modal: class { show() {} hide() {} static getInstance() { return null; } static getOrCreateInstance() { return new this(); } } };
  window.confirm = () => true;
  let promptQueue = [];
  window.prompt = () => (promptQueue.length ? promptQueue.shift() : 'Low quality scan');
  const alerts = [];
  window.alert = (msg) => alerts.push(String(msg));

  const firebaseMock = Object.assign(() => ({}), {
    apps: [{}],
    initializeApp: () => firebaseMock,
    firestore: Object.assign(() => db, {
      FieldValue: { serverTimestamp: () => new Date().toISOString(), increment: (n) => n },
      Timestamp: { now: () => new Date() },
    }),
    storage: () => ({ ref: () => ({ put: async () => {} }) }),
    auth: Object.assign(() => authMock, { GoogleAuthProvider: function() {} }),
  });
  window.firebase = firebaseMock;

  let workerOnline = true;
  const workerAutoRegisterCalls = [];
  window.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href.includes('/api/contributors/auto-register')) {
      const body = JSON.parse(init.body || '{}');
      workerAutoRegisterCalls.push(body);
      if (!workerOnline) {
        throw new Error('Worker offline (test injection)');
      }
      const email = String(body.email || '').trim().toLowerCase();
      const key = 'contrib_' + email.replace(/[^a-z0-9]/g, '_');
      if (store.contributors[key]) {
        return new Response(JSON.stringify({
          status: 'ok',
          action: 'skipped',
          duplicate: true,
          courseFilled: false,
          contributor: { id: key, name: store.contributors[key].name, course: store.contributors[key].course, formattedName: `${store.contributors[key].name} {${store.contributors[key].course}}` },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      store.contributors[key] = { name: body.name, email, course: body.course || '', avatar: 'PV', role: body.role || 'PYQs Provider', source: 'auto-approval' };
      const formatted = body.course ? `${body.name} {${body.course}}` : body.name;
      return new Response(JSON.stringify({
        status: 'ok',
        action: 'added',
        duplicate: false,
        courseFilled: false,
        contributor: { id: key, name: body.name, course: body.course || '', formattedName: formatted },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (href.includes('/api/invalidate') || href.includes('/api/email/')) {
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  window.eval(docTypesJs);
  window.eval(pointsJs);
  window.eval(adminJs);
  await wait(40);
  await Promise.all(authListeners.map((fn) => fn(adminUser)));
  await wait(80);
  window.showAdminView('review');
  await wait(80);

  // 3a. Reject does NOT register contributor
  await window.rejectSubmission('sub_reject');
  await wait(60);
  check('rejected submission is NOT added to contributors',
    workerAutoRegisterCalls.length === 0
    && !Object.values(store.contributors).some((c) => c.email === 'rejected@example.com'));
  check('pending submission is NOT added to contributors',
    !Object.values(store.contributors).some((c) => c.email === 'pending@example.com'));

  // 3b. Approve via Worker primary path (new contributor)
  alerts.length = 0;
  await window.approveSubmission('sub_priya_1');
  await wait(60);
  check('approving new PYQ calls POST /api/contributors/auto-register with normalized email',
    workerAutoRegisterCalls.length === 1 && workerAutoRegisterCalls[0].email === 'priya.verma@gmail.com');
  check('new contributor saved and legacy records preserved',
    !!store.contributors.contrib_priya_verma_gmail_com && !!store.contributors.legacy_dev);
  check('admin alert shows "PYQ Approved & Contributor added (Priya Verma {B.A.})"',
    alerts.some((m) => m.includes('PYQ Approved & Contributor added (Priya Verma {B.A.})')), alerts.join(' | '));
  check('admin toast renders "PYQ Approved & Contributor added (Priya Verma {B.A.})"',
    (window.document.getElementById('adminToastContainer')?.textContent || '').includes('PYQ Approved & Contributor added (Priya Verma {B.A.})'));

  // 3c. Approve duplicate email via Worker path
  alerts.length = 0;
  await window.approveSubmission('sub_priya_2');
  await wait(60);
  check('duplicate approval shows "PYQ Approved (Contributor already exists — skipped duplicate)"',
    alerts.some((m) => m.includes('PYQ Approved (Contributor already exists — skipped duplicate)')), alerts.join(' | '));
  check('no duplicate contributor created for Priya Verma',
    Object.values(store.contributors).filter((c) => c.email === 'priya.verma@gmail.com').length === 1);

  // 3d. Firestore fallback path when Worker is offline
  workerOnline = false;
  alerts.length = 0;
  await window.approveSubmission('sub_ananya_1');
  await wait(60);
  check('Firestore fallback adds Ananya Rao {B.Com} when Worker unreachable',
    store.contributors.contrib_ananya_rao_example_com?.course === 'B.Com'
    && alerts.some((m) => m.includes('PYQ Approved & Contributor added (Ananya Rao {B.Com})')));

  alerts.length = 0;
  await window.approveSubmission('sub_ananya_2');
  await wait(60);
  check('Firestore fallback skips duplicate email & preserves existing course (B.Com)',
    store.contributors.contrib_ananya_rao_example_com?.course === 'B.Com'
    && Object.values(store.contributors).filter((c) => c.email === 'ananya.rao@example.com').length === 1
    && alerts.some((m) => m.includes('PYQ Approved (Contributor already exists — skipped duplicate)')));

  // Existing contributor with empty course gets missing course filled
  alerts.length = 0;
  await window.approveSubmission('sub_vikram');
  await wait(60);
  check('Firestore fallback fills missing course on existing contributor without duplicating',
    store.contributors.legacy_nocourse.course === 'B.Tech'
    && Object.values(store.contributors).filter((c) => c.email === 'vikram@example.com').length === 1
    && alerts.some((m) => m.includes('skipped duplicate')));

  // 3e. Contributors tab renders `Name {Course}` and manual edit preserves private email
  window.showAdminView('contributors');
  await wait(60);
  const adminListText = window.document.getElementById('contributorsList').textContent || '';
  check('admin contributors list renders formatted Name {Course} and plain Name for legacy',
    adminListText.includes('Priya Verma {B.A.}')
    && adminListText.includes('Old Hero')
    && !adminListText.includes('{}'));
  check('optional manual #addContributorForm exposes #contributorCourse & #contributorEmail',
    !!window.document.getElementById('contributorCourse') && !!window.document.getElementById('contributorEmail'));

  promptQueue = ['Vikram Kumar', 'B.Tech CSE', 'PYQs Provider'];
  window.editContributor('legacy_nocourse');
  await wait(60);
  check('editContributor updates name/course via merge while preserving private deduplication email',
    store.contributors.legacy_nocourse.name === 'Vikram Kumar'
    && store.contributors.legacy_nocourse.course === 'B.Tech CSE'
    && store.contributors.legacy_nocourse.email === 'vikram@example.com');
}

// ── 4. Public contributors.html rendering ───────────────────────────────
console.log('\n4. Public contributors.html rendering (`Name {Course}` + fallback + zero PII)');
{
  const contribHtml = readFileSync(path.join(ROOT, 'contributors.html'), 'utf8');
  const pointsJs = readFileSync(path.join(ROOT, 'points.js'), 'utf8');
  const docTypesJs = readFileSync(path.join(ROOT, 'document-types.js'), 'utf8');
  const scriptJs = readFileSync(path.join(ROOT, 'script.js'), 'utf8');

  const dom = new JSDOM(contribHtml, { url: 'http://localhost:8000/contributors.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.DSMNRU_API_URL = 'https://dsmnru-pyq-api.kush210431-cloudflare.workers.dev';
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.scrollTo = () => {};
  window.bootstrap = { Modal: class { show() {} hide() {} static getInstance() { return null; } static getOrCreateInstance() { return new this(); } } };

  window.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/api/contributors')) {
      return new Response(JSON.stringify([
        { id: 'c1', name: 'Rahul Sharma', course: 'B.Tech', formattedName: 'Rahul Sharma {B.Tech}', avatar: 'RS', role: 'PYQs Provider', points: 30, email: 'rogue-should-never-render@example.com' },
        { id: 'c2', name: 'Priya Verma', course: 'B.A.', formattedName: 'Priya Verma {B.A.}', avatar: 'PV', role: 'PYQs Provider', points: 10 },
        { id: 'c3', name: 'Aarav', course: '', avatar: 'A', role: 'PYQs Provider' },
        { id: 'c4', name: 'Kiran {B.Sc.}', avatar: 'K', role: 'PYQs Provider' },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 404, headers: { 'Content-Type': 'application/json' } });
  };

  window.eval(pointsJs);
  window.eval(docTypesJs);
  window.eval(scriptJs);
  await wait(120);

  const grid = window.document.getElementById('contributorsGrid');
  const headings = Array.from(grid.querySelectorAll('.contributor-card h5')).map((el) => el.textContent.trim());
  check('contributors.html renders "Rahul Sharma {B.Tech}"', headings.includes('Rahul Sharma {B.Tech}'), JSON.stringify(headings));
  check('contributors.html renders "Priya Verma {B.A.}"', headings.includes('Priya Verma {B.A.}'), JSON.stringify(headings));
  check('contributors.html renders legacy contributor without course as plain "Aarav" (no {})',
    headings.includes('Aarav') && !grid.innerHTML.includes('{}'));
  check('contributors.html renders legacy embedded-brace "Kiran {B.Sc.}" without double braces',
    headings.includes('Kiran {B.Sc.}'), JSON.stringify(headings));
  check('contributors.html renders points badge', (grid.textContent || '').includes('30 pts'));
  check('contributors.html NEVER renders raw email address (defense-in-depth)',
    !grid.innerHTML.includes('rogue-should-never-render@example.com') && !grid.innerHTML.includes('@'));
}

console.log(`\n========================================================\nContributor Automation Results: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
