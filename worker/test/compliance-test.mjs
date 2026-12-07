/**
 * Indian Legal, Privacy (DPDP Act 2023), Intermediary (IT Act Sec 79 / IT Rules 2021),
 * Copyright Sec 52, Security Hardening, Sygil External Support, & WCAG 2.1 AA Compliance Suite.
 *
 * Run: cd worker && npm run test:compliance
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT, exportJWK } from 'jose';

import {
  ALLOWED_UPLOAD_MIME_TYPES,
  MAX_UPLOAD_FILE_SIZE_BYTES,
  verifyFileMagicBytes,
  validateUploadFile,
  validatePublicReportPayload,
  sanitizePublicPyq,
  sanitizePublicContributor,
} from '../src/validation.js';
import { resetLocalRateLimitState } from '../src/rateLimit.js';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const readRoot = (f) => readFileSync(path.join(ROOT, f), 'utf8');

let pass = 0;
let fail = 0;
function check(name, condition, detail = '') {
  if (condition) {
    pass += 1;
    console.log(`  ✅ ${name}`);
  } else {
    fail += 1;
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

console.log('\n🛡️  Compliance Verification Suite\n');

// ── 1. Upload MIME / Extension / Size / Magic-Byte Validation ───────
console.log('1. Upload validation (MIME, magic bytes, <= 10 MB)');
{
  const pdfMagic = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4
  const jpgMagic = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webpMagic = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><script>alert(1)</script>');

  check('allowed MIME list matches strict spec',
    ALLOWED_UPLOAD_MIME_TYPES.length === 4
      && ALLOWED_UPLOAD_MIME_TYPES.includes('application/pdf')
      && ALLOWED_UPLOAD_MIME_TYPES.includes('image/jpeg')
      && ALLOWED_UPLOAD_MIME_TYPES.includes('image/png')
      && ALLOWED_UPLOAD_MIME_TYPES.includes('image/webp'));
  check('MAX_UPLOAD_FILE_SIZE_BYTES is exactly 10 MB',
    MAX_UPLOAD_FILE_SIZE_BYTES === 10 * 1024 * 1024);

  check('valid PDF magic bytes accepted', verifyFileMagicBytes(pdfMagic, 'application/pdf'));
  check('valid JPEG magic bytes accepted', verifyFileMagicBytes(jpgMagic, 'image/jpeg'));
  check('valid PNG magic bytes accepted', verifyFileMagicBytes(pngMagic, 'image/png'));
  check('valid WebP magic bytes accepted', verifyFileMagicBytes(webpMagic, 'image/webp'));
  check('HTML spoofed as PDF rejected by magic bytes', !verifyFileMagicBytes(htmlBytes, 'application/pdf'));
  check('PDF spoofed as PNG rejected by magic bytes', !verifyFileMagicBytes(pdfMagic, 'image/png'));

  check('validateUploadFile accepts clean PDF <= 10 MB',
    validateUploadFile({ fileName: 'dbms-2025.pdf', mimeType: 'application/pdf', size: 1024, headerBytes: pdfMagic }).ok === true);
  check('validateUploadFile accepts clean WebP <= 10 MB',
    validateUploadFile({ fileName: 'page1.webp', mimeType: 'image/webp', size: 2048, headerBytes: webpMagic }).ok === true);
  check('validateUploadFile rejects > 10 MB',
    validateUploadFile({ fileName: 'huge.pdf', mimeType: 'application/pdf', size: MAX_UPLOAD_FILE_SIZE_BYTES + 1, headerBytes: pdfMagic }).ok === false);
  check('validateUploadFile rejects SVG (XSS vector)',
    validateUploadFile({ fileName: 'x.svg', mimeType: 'image/svg+xml', size: 200, headerBytes: htmlBytes }).ok === false);
  check('validateUploadFile rejects executable',
    validateUploadFile({ fileName: 'x.exe', mimeType: 'application/x-msdownload', size: 200, headerBytes: htmlBytes }).ok === false);
  check('validateUploadFile rejects HTML disguised as .pdf',
    validateUploadFile({ fileName: 'fake.pdf', mimeType: 'application/pdf', size: 200, headerBytes: htmlBytes }).ok === false);
}

// ── 2. Public PII Sanitizers ────────────────────────────────────────
console.log('\n2. Public PII stripping (/api/pyqs, /api/contributors)');
{
  const dirtyPyq = {
    id: 'pyq_1',
    title: 'DBMS 2025',
    course: 'B.Tech',
    uploader: 'ananya@gmail.com',
    uploaderName: 'Ananya',
    uploaderEmail: 'ananya@gmail.com',
    studentEmail: 'ananya@gmail.com',
    email: 'ananya@gmail.com',
    phone: '+919876543210',
    phoneNumber: '9876543210',
    mobile: '9876543210',
    url: 'https://example.com/dbms.pdf',
  };
  const cleanPyq = sanitizePublicPyq(dirtyPyq);
  const serializedPyq = JSON.stringify(cleanPyq);
  check('sanitizePublicPyq strips emails & phone numbers',
    !serializedPyq.includes('ananya@gmail.com') && !serializedPyq.includes('9876543210'));
  check('sanitizePublicPyq keeps public title/course/url',
    cleanPyq.title === 'DBMS 2025' && cleanPyq.course === 'B.Tech' && cleanPyq.url === 'https://example.com/dbms.pdf');

  const dirtyContributor = {
    id: 'c1',
    name: 'rahul.sharma@gmail.com',
    email: 'rahul.sharma@gmail.com',
    phone: '9876543210',
    role: 'Contributor',
    points: 40,
    approvedCount: 4,
    uid: 'secret_uid_123',
  };
  const cleanContributor = sanitizePublicContributor(dirtyContributor);
  const serializedContrib = JSON.stringify(cleanContributor);
  check('sanitizePublicContributor strips raw email, phone, uid',
    !serializedContrib.includes('rahul.sharma@gmail.com')
      && !serializedContrib.includes('9876543210')
      && !serializedContrib.includes('secret_uid_123'));
  check('sanitizePublicContributor retains points & safe display name',
    cleanContributor.points === 40 && typeof cleanContributor.name === 'string' && !cleanContributor.name.includes('@'));
}

// ── 3. Report / Takedown Payload Validation ─────────────────────────
console.log('\n3. Report / Takedown payload validation');
{
  const missingConsent = validatePublicReportPayload({
    type: 'broken_link',
    title: 'DBMS 2024',
    course: 'B.Tech',
    details: 'Server 1 returns 404',
    privacyConsent: false,
  });
  check('report without privacyConsent rejected', missingConsent.ok === false);

  const takedownNoEmail = validatePublicReportPayload({
    type: 'copyright_takedown',
    title: 'DBMS Textbook',
    details: 'Publisher copyright notice for immediate removal',
    privacyConsent: true,
  });
  check('copyright_takedown without email rejected (needed for 24h ack)', takedownNoEmail.ok === false);

  const takedownOk = validatePublicReportPayload({
    type: 'privacy_takedown',
    title: 'Admit card accidentally uploaded',
    details: 'Contains student roll number and personal phone number',
    email: 'Student@Example.com',
    complainantName: 'Priya Singh',
    paperUrl: 'https://dsmnru-pyq.netlify.app/pyq/sample-paper',
    privacyConsent: true,
  });
  check('valid privacy_takedown accepted & email normalized',
    takedownOk.ok === true && takedownOk.value.email === 'student@example.com' && takedownOk.value.isTakedown === true);
}

// ── 4. Worker Live Integration (/api/report, /api/upload, /api/user/export, /api/user/delete, /api/contributors) ──
console.log('\n4. Worker integration routes (mocked Firestore, GoFile, Resend, Identity Toolkit)');
{
  // Build test RS256 keypair for Firebase Auth ID token verification
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  const pemBody = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n');
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----\n`;
  const testJwk = await exportJWK(keyPair.publicKey);
  testJwk.kid = 'compliance-test-kid';
  testJwk.alg = 'RS256';
  testJwk.use = 'sig';

  const userToken = await new SignJWT({ email: 'student.dpdp@example.com', email_verified: true, name: 'Aarav Verma' })
    .setProtectedHeader({ alg: 'RS256', kid: testJwk.kid })
    .setIssuer('https://securetoken.google.com/dsmnru-data')
    .setAudience('dsmnru-data')
    .setSubject('uid_dpdp_123')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(keyPair.privateKey);

  const mockKv = new Map();
  const PYQ_CACHE = {
    async get(k, opts) {
      const val = mockKv.get(k);
      if (val === undefined) return null;
      return opts && opts.type === 'json' ? JSON.parse(val) : val;
    },
    async put(k, v) { mockKv.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { mockKv.delete(k); },
  };
  globalThis.caches = {
    default: {
      async match() { return undefined; },
      async put() {},
      async delete() { return true; },
    },
  };

  const createdDocs = [];
  const deletedDocPaths = [];
  const patchedDocPaths = [];
  const sentEmails = [];
  const deletedAuthUids = [];

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init.method || 'GET').toUpperCase();

    // Google JWKS for Firebase ID token verification
    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [testJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
      });
    }
    // Google OAuth2 service-account token
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-sa-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // Resend email API
    if (url.includes('api.resend.com/emails')) {
      const payload = JSON.parse(init.body || '{}');
      sentEmails.push(payload);
      return new Response(JSON.stringify({ id: `em_${sentEmails.length}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // Identity Toolkit accounts:delete
    if (url.includes('identitytoolkit.googleapis.com') && url.includes('accounts:delete')) {
      const payload = JSON.parse(init.body || '{}');
      deletedAuthUids.push(payload.localId);
      return new Response(JSON.stringify({ kind: 'identitytoolkit#DeleteAccountResponse' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // GoFile upload mock
    if (url.includes('api.gofile.io/servers')) {
      return new Response(JSON.stringify({ status: 'ok', data: { servers: [{ name: 'store1' }] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.toLowerCase().includes('gofile.io/uploadfile')) {
      return new Response(JSON.stringify({ status: 'ok', data: { downloadPage: 'https://gofile.io/d/CLEANPDF' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // Firestore runQuery
    if (url.includes(':runQuery') && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      const col = body.structuredQuery?.from?.[0]?.collectionId;
      if (col === 'pendingUploads') {
        return new Response(JSON.stringify([
          {
            document: {
              name: 'projects/dsmnru-data/databases/(default)/documents/pendingUploads/pu_pending',
              fields: {
                title: { stringValue: 'Pending Paper' },
                status: { stringValue: 'pending' },
                studentEmail: { stringValue: 'student.dpdp@example.com' },
                studentName: { stringValue: 'Aarav Verma' },
              },
            },
          },
          {
            document: {
              name: 'projects/dsmnru-data/databases/(default)/documents/pendingUploads/pu_approved',
              fields: {
                title: { stringValue: 'Approved Paper' },
                status: { stringValue: 'approved' },
                studentEmail: { stringValue: 'student.dpdp@example.com' },
                studentName: { stringValue: 'Aarav Verma' },
              },
            },
          },
        ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (col === 'contributors') {
        return new Response(JSON.stringify([
          {
            document: {
              name: 'projects/dsmnru-data/databases/(default)/documents/contributors/c1',
              fields: {
                name: { stringValue: 'Sneha Gupta' },
                email: { stringValue: 'sneha.private@gmail.com' },
                phone: { stringValue: '+919999888877' },
                points: { integerValue: '50' },
                contributions: { integerValue: '5' },
              },
            },
          },
        ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify([{ readTime: '2026-12-07T00:00:00Z' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // Firestore documents CRUD
    if (url.includes('firestore.googleapis.com/v1/projects/dsmnru-data/databases/(default)/documents/')) {
      const docPath = url.split('/documents/')[1].split('?')[0];
      if (method === 'GET') {
        if (docPath === 'users/uid_dpdp_123') {
          return new Response(JSON.stringify({
            name: `projects/dsmnru-data/databases/(default)/documents/${docPath}`,
            fields: {
              name: { stringValue: 'Aarav Verma' },
              email: { stringValue: 'student.dpdp@example.com' },
              course: { stringValue: 'B.Tech' },
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (docPath === 'reward_accounts/student_dpdp_example_com') {
          return new Response(JSON.stringify({
            name: `projects/dsmnru-data/databases/(default)/documents/${docPath}`,
            fields: {
              email: { stringValue: 'student.dpdp@example.com' },
              points: { integerValue: '10' },
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: { code: 404, message: 'NOT_FOUND' } }), { status: 404 });
      }
      if (method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        createdDocs.push({ col: docPath, body });
        return new Response(JSON.stringify({
          name: `projects/dsmnru-data/databases/(default)/documents/${docPath}/doc_${createdDocs.length}`,
          fields: body.fields || {},
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'PATCH') {
        patchedDocPaths.push(docPath);
        return new Response(JSON.stringify({
          name: `projects/dsmnru-data/databases/(default)/documents/${docPath}`,
          fields: {},
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'DELETE') {
        deletedDocPaths.push(docPath);
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return new Response('Unhandled mock fetch: ' + url, { status: 500 });
  };

  try {
    const workerModule = await import('../src/index.js');
    const worker = workerModule.default;
    const env = {
      PYQ_CACHE,
      FIREBASE_PROJECT_ID: 'dsmnru-data',
      FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        type: 'service_account',
        project_id: 'dsmnru-data',
        private_key_id: 'test-key-id',
        private_key: privateKeyPem,
        client_email: 'sa@dsmnru-data.iam.gserviceaccount.com',
        client_id: '123',
      }),
      ALLOWED_ORIGINS: 'https://dsmnru-pyq.email,https://dsmnru-pyq.netlify.app',
      RESEND_API_KEY: 're_test_key',
      RESEND_FROM_EMAIL: 'noreply@dsmnrupyq.lovie.me',
      ADMIN_EMAIL: 'contact@dsmnrupyq.lovie.me',
    };
    const pendingWaitUntil = [];
    const ctx = { waitUntil(p) { pendingWaitUntil.push(Promise.resolve(p).catch(() => {})); } };
    const call = (pathStr, { method = 'GET', origin = 'https://dsmnru-pyq.email', ip = '203.0.113.10', headers = {}, body } = {}) => {
      const h = new Headers(headers);
      if (origin) h.set('Origin', origin);
      h.set('CF-Connecting-IP', ip);
      return worker.fetch(new Request(`https://api.test${pathStr}`, { method, headers: h, body }), env, ctx);
    };

    resetLocalRateLimitState();

    // GET /api/contributors strips email & phone
    const cRes = await call('/api/contributors');
    const cJson = await cRes.json();
    const cRaw = JSON.stringify(cJson);
    check('GET /api/contributors succeeds & omits raw email/phone',
      cRes.status === 200 && !cRaw.includes('sneha.private@gmail.com') && !cRaw.includes('9999888877'));

    // POST /api/report (unauthenticated copyright takedown)
    const rRes = await call('/api/report', {
      method: 'POST',
      ip: '203.0.113.11',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'copyright_takedown',
        title: 'Commercial Textbook PDF',
        course: 'B.Tech',
        paperUrl: 'https://dsmnru-pyq.netlify.app/pyq/sample',
        details: 'Published textbook infringing copyright; please remove.',
        email: 'rights@publisher.example',
        complainantName: 'Publisher Legal',
        privacyConsent: true,
      }),
    });
    const rJson = await rRes.json();
    await Promise.all(pendingWaitUntil);
    check('POST /api/report accepts unauthenticated copyright_takedown (201)',
      rRes.status === 201
        && rJson.status === 'ok'
        && rJson.type === 'copyright_takedown'
        && rJson.acknowledgementEmailSent === true
        && /^GRV-/.test(rJson.referenceId || ''),
      JSON.stringify(rJson));
    check('POST /api/report triggers Resend ack + admin alert emails',
      sentEmails.length >= 1 && sentEmails.some((e) => (Array.isArray(e.to) ? e.to : [e.to]).includes('rights@publisher.example')));

    // Rate limiting on POST /api/report (10/min)
    let hit429 = false;
    for (let i = 0; i < 12; i++) {
      const res = await call('/api/report', {
        method: 'POST',
        ip: '203.0.113.12',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'broken_link',
          title: `Paper ${i}`,
          course: 'B.Tech',
          details: '404 broken link',
          privacyConsent: true,
        }),
      });
      if (res.status === 429) {
        hit429 = true;
        break;
      }
    }
    check('POST /api/report enforces 10/min public write rate limit (returns 429)', hit429);

    // POST /api/upload rejects spoofed file MIME
    const badForm = new FormData();
    badForm.append('title', 'Fake PDF');
    badForm.append('studentName', 'Test');
    badForm.append('studentEmail', 'test@example.com');
    badForm.append('privacyConsent', 'true');
    badForm.append('contentDeclaration', 'true');
    badForm.append('file', new Blob(['<html>bad</html>'], { type: 'application/pdf' }), 'fake.pdf');
    const badUp = await call('/api/upload', { method: 'POST', ip: '203.0.113.13', body: badForm });
    check('POST /api/upload rejects HTML spoofed as application/pdf (400/415)',
      badUp.status === 400 || badUp.status === 415);

    // POST /api/upload rejects missing consent
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
    const noConsentForm = new FormData();
    noConsentForm.append('title', 'Real PDF');
    noConsentForm.append('studentName', 'Test');
    noConsentForm.append('studentEmail', 'test@example.com');
    noConsentForm.append('privacyConsent', 'false');
    noConsentForm.append('contentDeclaration', 'true');
    noConsentForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'real.pdf');
    const noConsentUp = await call('/api/upload', { method: 'POST', ip: '203.0.113.14', body: noConsentForm });
    check('POST /api/upload rejects missing privacyConsent (400)', noConsentUp.status === 400);

    // POST /api/upload accepts clean PDF with valid magic bytes & both consents
    const okForm = new FormData();
    okForm.append('title', 'DBMS 2025 PYQ');
    okForm.append('studentName', 'Aarav');
    okForm.append('studentEmail', 'aarav@example.com');
    okForm.append('course', 'B.Tech');
    okForm.append('semester', '4th');
    okForm.append('privacyConsent', 'true');
    okForm.append('contentDeclaration', 'true');
    okForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'dbms-2025.pdf');
    const okUp = await call('/api/upload', { method: 'POST', ip: '203.0.113.17', body: okForm });
    check('POST /api/upload accepts valid PDF + magic bytes + consents (201/200)',
      okUp.status === 201 || okUp.status === 200, `status=${okUp.status}`);

    // GET /api/user/export requires auth
    const expUnauth = await call('/api/user/export', { ip: '203.0.113.15' });
    check('GET /api/user/export returns 401 without Bearer token', expUnauth.status === 401);

    // GET /api/user/export authenticated returns JSON with Cache-Control: no-store
    const expAuth = await call('/api/user/export', {
      ip: '203.0.113.15',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const expJson = await expAuth.json();
    check('GET /api/user/export returns 200 with no-store & profile/rewards/submissions',
      expAuth.status === 200
        && /no-store/i.test(expAuth.headers.get('Cache-Control') || '')
        && /attachment/i.test(expAuth.headers.get('Content-Disposition') || '')
        && expJson.account?.uid === 'uid_dpdp_123'
        && expJson.profile?.email === 'student.dpdp@example.com'
        && expJson.contributorRewards?.account?.points === 10
        && Array.isArray(expJson.submissions) && expJson.submissions.length === 2,
      JSON.stringify(expJson));

    // POST /api/user/delete requires auth
    const delUnauth = await call('/api/user/delete', { method: 'POST', ip: '203.0.113.16' });
    check('POST /api/user/delete returns 401 without Bearer token', delUnauth.status === 401);

    // DELETE /api/user/delete authenticated erases pending + profile + rewards, anonymizes approved, deletes Auth user
    const delAuth = await call('/api/user/delete', {
      method: 'DELETE',
      ip: '203.0.113.16',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const delJson = await delAuth.json();
    check('DELETE /api/user/delete succeeds (200) & calls accounts:delete',
      delAuth.status === 200 && delJson.status === 'ok' && deletedAuthUids.includes('uid_dpdp_123'),
      JSON.stringify(delJson));
    check('DELETE /api/user/delete removes profile, reward account, and pending upload',
      deletedDocPaths.includes('users/uid_dpdp_123')
        && deletedDocPaths.includes('reward_accounts/student_dpdp_example_com')
        && deletedDocPaths.includes('pendingUploads/pu_pending'));
    check('DELETE /api/user/delete anonymizes historical approved submission (preserves paper)',
      patchedDocPaths.includes('pendingUploads/pu_approved'));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ── 5. consent.js DPDP Consent Manager (JSDOM) ──────────────────────
console.log('\n5. DPDP Consent Manager (consent.js)');
{
  const consentSrc = readRoot('consent.js');
  const dom = new JSDOM(`<!doctype html><html lang="en"><body>
    <button type="button" data-open-consent>Privacy &amp; Cookie Settings</button>
    <script type="text/plain" data-consent-category="analytics">window.__analyticsRan = true;</script>
  </body></html>`, { url: 'https://dsmnru-pyq.email/', runScripts: 'dangerously' });
  const { window } = dom;
  window.eval(consentSrc);
  if (window.document.readyState === 'loading') {
    window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  }

  check('DSMNRUConsent API mounted on window', !!window.DSMNRUConsent);
  check('STORAGE_KEY is dsmnru_consent_v1', window.DSMNRUConsent.STORAGE_KEY === 'dsmnru_consent_v1');
  check('deferred analytics script blocked before consent', !window.__analyticsRan);
  check('ga-disable flag enabled by default', window['ga-disable-G-VL6V3T96YX'] === true);

  const banner = window.document.getElementById('dsmnruConsentBanner');
  check('banner displays on first visit with equal-prominence buttons',
    !!banner
      && banner.querySelectorAll('.consent-btn-equal').length === 3
      && /Accept All/.test(banner.textContent)
      && /Reject Non-Essential/.test(banner.textContent)
      && /Manage Preferences/.test(banner.textContent));

  // Open Preferences modal and ensure zero pre-ticked optional checkboxes
  window.document.querySelector('[data-open-consent]').click();
  const modal = window.document.getElementById('dsmnruConsentModal');
  check('preferences modal opens via [data-open-consent] with zero pre-ticked optional checkboxes',
    !!modal
      && window.document.getElementById('consentTogglePreferences').checked === false
      && window.document.getElementById('consentToggleAnalytics').checked === false
      && window.document.getElementById('consentToggleMarketing').checked === false);

  // Reject Non-Essential
  window.DSMNRUConsent.rejectNonEssential();
  const storedReject = JSON.parse(window.localStorage.getItem('dsmnru_consent_v1') || '{}');
  check('rejectNonEssential stores timestamp + version 1.0 + analytics:false',
    storedReject.version === '1.0'
      && typeof storedReject.timestamp === 'string' && storedReject.timestamp.length >= 20
      && storedReject.essential === true
      && storedReject.analytics === false
      && storedReject.marketing === false);
  check('deferred analytics script stays blocked after reject', !window.__analyticsRan);

  // Accept All activates deferred script & flips ga-disable
  window.DSMNRUConsent.acceptAll();
  const storedAccept = JSON.parse(window.localStorage.getItem('dsmnru_consent_v1') || '{}');
  check('acceptAll stores analytics:true & activates deferred script',
    storedAccept.analytics === true
      && window.__analyticsRan === true
      && window['ga-disable-G-VL6V3T96YX'] === false);
}

// ── 6. Static Repository-Wide Compliance Audit ──────────────────────
console.log('\n6. Static HTML / Config / Policy compliance audit');
{
  check('NO refund.html exists (no internal payment gateway)', !existsSync(path.join(ROOT, 'refund.html')));

  const netlify = readRoot('netlify.toml');
  check('netlify.toml enforces X-Frame-Options = "DENY"', /X-Frame-Options\s*=\s*"DENY"/.test(netlify));
  check('netlify.toml enforces X-Content-Type-Options = "nosniff"', /X-Content-Type-Options\s*=\s*"nosniff"/.test(netlify));
  check('netlify.toml enforces Referrer-Policy = "strict-origin-when-cross-origin"', /Referrer-Policy\s*=\s*"strict-origin-when-cross-origin"/.test(netlify));
  check('netlify.toml enforces Permissions-Policy', /Permissions-Policy\s*=/.test(netlify));

  const corsJson = JSON.parse(readRoot('cors.json'));
  const origins = corsJson[0]?.origin || [];
  check('cors.json restricted strictly to two production origins',
    origins.length === 2
      && origins.includes('https://dsmnru-pyq.email')
      && origins.includes('https://dsmnru-pyq.netlify.app'));

  const sw = readRoot('sw.js');
  check('sw.js caches /consent.js', sw.includes('/consent.js'));

  const rules = readRoot('firestore.rules');
  check('firestore.rules allows takedown & grievance feedback types',
    rules.includes('copyright_takedown') && rules.includes('privacy_takedown') && rules.includes('grievance'));

  const PUBLIC_HTML = ['index.html', 'contributors.html', 'links.html', 'tools.html', 'paper.html', 'download.html', 'privacy.html', 'terms.html', '404.html'];
  for (const file of PUBLIC_HTML) {
    const html = readRoot(file);
    const parsedDoc = new JSDOM(html).window.document;
    const phoneEl = parsedDoc.getElementById('profilePhone');
    check(`${file}: copyright year 2026 & no stale 2025 copyright`,
      html.includes('2026') && !/&copy;\s*2025/.test(html));
    check(`${file}: links Sygil with target="_blank" rel="noopener noreferrer"`,
      /href="https:\/\/www\.sygil\.app\/dsmnrupyq\/support"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/.test(html));
    check(`${file}: links Privacy Policy, Terms & Conditions, Grievance / Takedown, Download App`,
      /privacy\.html/.test(html) && /terms\.html/.test(html) && /privacy\.html#grievance/.test(html) && /download\.html/.test(html));
    check(`${file}: displays non-affiliation & Section 52 educational notice`,
      /not affiliated with/i.test(html) && /Section 52/i.test(html));
    check(`${file}: no required attribute on #profilePhone`,
      !phoneEl || !phoneEl.hasAttribute('required'));
    check(`${file}: no target="_blank" without rel="noopener noreferrer"`,
      Array.from(parsedDoc.querySelectorAll('a[target="_blank"]'))
        .every((a) => {
          const rel = (a.getAttribute('rel') || '').toLowerCase().split(/\s+/);
          return rel.includes('noopener') && rel.includes('noreferrer');
        }));
  }

  for (const file of ['index.html', 'contributors.html', 'links.html', 'tools.html', 'paper.html', 'download.html']) {
    const html = readRoot(file);
    check(`${file}: loads /consent.js & has skip-to-content link`,
      html.includes('src="/consent.js"') && html.includes('class="skip-to-content"'));
  }

  // Zero pre-ticked emailNotifications on index.html
  const indexHtml = readRoot('index.html');
  check('index.html: #emailNotifications is NOT pre-ticked',
    !/id="emailNotifications"[^>]*\bchecked\b/.test(indexHtml));
  check('index.html: all form consent checkboxes exist and are unchecked & required',
    ['signupPrivacyConsent', 'uploadPrivacyConsent', 'uploadContentDeclaration', 'reportPrivacyConsent', 'requestPrivacyConsent']
      .every((id) => new RegExp(`id="${id}"[^>]*\\brequired\\b`).test(indexHtml)
        && !new RegExp(`id="${id}"[^>]*\\bchecked\\b`).test(indexHtml)));

  // Legal documents contain key Indian statutory clauses
  const privacyHtml = readRoot('privacy.html');
  check('privacy.html: under-18 verifiable parental consent + DPDP rights + Grievance Officer SLA',
    /under\s*<strong>18 years of age<\/strong>/i.test(privacyHtml)
      && /verifiable/i.test(privacyHtml)
      && /contact@dsmnrupyq\.lovie\.me/.test(privacyHtml)
      && /24 hours/i.test(privacyHtml)
      && /15 days/i.test(privacyHtml)
      && /7 December 2026/.test(privacyHtml));

  const termsHtml = readRoot('terms.html');
  check('terms.html: IT Act Sec 79 safe harbor + IT Rules 2021 prohibited content + Copyright Sec 52 + Grievance SLA',
    /Section 79/i.test(termsHtml)
      && /Rule 3\(1\)\(b\)/i.test(termsHtml)
      && /Section 52/i.test(termsHtml)
      && /leaked/i.test(termsHtml)
      && /admit cards/i.test(termsHtml)
      && /contact@dsmnrupyq\.lovie\.me/.test(termsHtml)
      && /7 December 2026/.test(termsHtml));
}

console.log(`\n========================================================`);
console.log(`Compliance Results: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
