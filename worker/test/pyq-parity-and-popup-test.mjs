/**
 * Automated verification for:
 *  1) Individual `/pyq/[slug]` full UI, SEO, contributor `Name {Course}` badge & DPDP compliance parity.
 *  2) Global timed Volunteer & Voluntary Support Popup (6s trigger, mandatory 10s countdown,
 *     strictly in-memory per-view re-trigger, SPA navigation hooks, accessibility, theme toggle).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import {
  createSeoPaper,
  renderSeoPaperHtml,
  renderPyqNotFoundPage,
  renderPyqUnavailablePage,
  buildSeoDescription,
} from '../src/seo.js';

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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const paperTemplate = read('paper.html');
const supportPopupSrc = read('support-popup.js');
const pointsSrc = read('points.js');
const docTypesSrc = read('document-types.js');
const paperJsSrc = read('paper.js');
const swSrc = read('sw.js');
const netlifyToml = read('netlify.toml');

console.log('\n=== Part 1: /pyq/[slug] UI, SEO & Compliance Parity ===');
{
  check('netlify.toml rewrites /pyq/* to Cloudflare Worker (200, force = true)',
    /from\s*=\s*"\/pyq\/\*"[\s\S]*status\s*=\s*200[\s\S]*force\s*=\s*true/.test(netlifyToml));

  const indexItem = {
    id: 'pyq_101',
    t: 'DBMS 2024 End Sem Paper',
    c: 'B.Tech',
    s: '3rd',
    se: '2024-25',
    b: 'CSE',
    su: 'Database Management Systems',
    sl: 'b-tech-3rd-sem-dbms-2024-25',
    v: 42,
    ts: 1735689600000,
    ty: 'pyq',
  };
  const docWithContrib = {
    id: 'pyq_101',
    title: 'DBMS 2024 End Sem Paper',
    course: 'B.Tech',
    semester: '3rd',
    session: '2024-25',
    branch: 'CSE',
    subject: 'Database Management Systems',
    studentName: 'Lav',
    studentCourse: 'BCA',
    studentEmail: 'secret.student@example.com',
    file: 'https://private-storage.example/dbms.pdf',
  };

  const seoPaper = createSeoPaper(indexItem, docWithContrib);
  check('createSeoPaper formats contributor as "Name {Course}"', seoPaper.contributor === 'Lav {BCA}', seoPaper.contributor);

  const seoPaperNoCourse = createSeoPaper(indexItem, { studentName: 'Asha', studentCourse: 'General' });
  check('createSeoPaper omits empty/General course braces', seoPaperNoCourse.contributor === 'Asha', seoPaperNoCourse.contributor);

  const seoPaperEmailName = createSeoPaper(indexItem, { uploadedBy: 'leak@example.com', studentCourse: 'MBA' });
  check('createSeoPaper refuses raw email addresses as contributor names', seoPaperEmailName.contributor === '', seoPaperEmailName.contributor);

  const desc = buildSeoDescription(seoPaper);
  check('SEO description removes stale "member preview" wording',
    !/member preview|members only/i.test(desc) && /no login required|free/i.test(desc), desc);

  const rendered = renderSeoPaperHtml(paperTemplate, seoPaper, indexItem.sl, [
    { id: 'pyq_102', t: 'Operating Systems 2024', c: 'B.Tech', s: '3rd', se: '2024-25', sl: 'b-tech-3rd-sem-os-2024-25' },
  ]);

  check('SSR /pyq/[slug] loads Manrope font & root-relative /styles.css',
    rendered.includes('family=Manrope') && rendered.includes('href="/styles.css"'));
  check('SSR /pyq/[slug] includes sticky top navbar with PYQs, Upload, Contributors, Tools, Links, Download App, Support',
    rendered.includes('site-sticky-header')
      && rendered.includes('href="/#upload-section"')
      && rendered.includes('> PYQs</a>')
      && rendered.includes('> Upload</a>')
      && rendered.includes('> Contributors</a>')
      && rendered.includes('> Tools</a>')
      && rendered.includes('> Links</a>')
      && rendered.includes('> Download App</a>')
      && rendered.includes('https://www.sygil.app/dsmnrupyq/support'));
  check('SSR /pyq/[slug] includes Light/Dark theme toggle button',
    rendered.includes('data-theme-toggle'));
  check('SSR /pyq/[slug] rewrites relative nav/footer links to root-relative paths',
    !rendered.includes('href="download.html"')
      && !rendered.includes('href="privacy.html"')
      && !rendered.includes('href="terms.html"')
      && rendered.includes('href="/download.html"')
      && rendered.includes('href="/privacy.html"')
      && rendered.includes('href="/terms.html"')
      && rendered.includes('href="/privacy.html#grievance"'));
  check('SSR /pyq/[slug] contains © 2026 footer, Sygil link & DPDP consent trigger',
    rendered.includes('2026')
      && rendered.includes('data-open-consent')
      && rendered.includes('src="/consent.js"')
      && rendered.includes('src="/points.js"')
      && rendered.includes('src="/support-popup.js"'));
  check('SSR /pyq/[slug] has zero login/member lock wall copy',
    !/Sign up to view this paper|for members only|member preview/i.test(rendered));
  check('SSR /pyq/[slug] renders sanitized Contributor "Lav {BCA}" without leaking email or PDF URL',
    rendered.includes('Lav {BCA}')
      && !rendered.includes('secret.student@example.com')
      && !rendered.includes('https://private-storage.example/dbms.pdf'));

  const jsonLdMatch = rendered.match(/<script[^>]*id="paperJsonLd"[^>]*>([\s\S]*?)<\/script>/);
  const parsedLd = jsonLdMatch ? JSON.parse(jsonLdMatch[1]) : null;
  const lr = parsedLd && Array.isArray(parsedLd['@graph'])
    ? parsedLd['@graph'].find((n) => n['@type'] === 'LearningResource')
    : null;
  check('SSR /pyq/[slug] emits valid LearningResource JSON-LD with isAccessibleForFree & contributor',
    Boolean(lr) && lr.isAccessibleForFree === true && lr.contributor?.name === 'Lav {BCA}');
  check('SSR /pyq/[slug] sets canonical URL, Open Graph & Twitter meta tags',
    rendered.includes(`https://dsmnru-pyq.netlify.app/pyq/${indexItem.sl}`)
      && rendered.includes('id="ogTitle"')
      && rendered.includes('id="ogUrl"')
      && rendered.includes('id="twitterTitle"'));

  const notFoundHtml = await renderPyqNotFoundPage().text();
  const unavailHtml = await renderPyqUnavailablePage().text();
  for (const [label, html] of [['404 /pyq/[slug]', notFoundHtml], ['503 /pyq/[slug]', unavailHtml]]) {
    check(`${label} response matches main UI, Manrope, navbar, theme toggle, © 2026 footer, consent.js & support-popup.js`,
      html.includes('family=Manrope')
        && html.includes('href="/styles.css"')
        && html.includes('site-sticky-header')
        && html.includes('data-theme-toggle')
        && html.includes('2026')
        && html.includes('data-open-consent')
        && html.includes('https://www.sygil.app/dsmnrupyq/support')
        && html.includes('src="/consent.js"')
        && html.includes('src="/support-popup.js"'));
  }
}

console.log('\n=== Part 1b: Public Pages Script Coverage & SW Cache ===');
{
  for (const file of ['index.html', 'paper.html', 'contributors.html', 'tools.html', 'links.html', 'download.html', '404.html']) {
    const html = read(file);
    check(`${file} loads /support-popup.js and /consent.js`,
      html.includes('src="/support-popup.js"') && html.includes('src="/consent.js"'));
  }
  for (const file of ['index.html', 'contributors.html', 'tools.html']) {
    const html = read(file);
    check(`${file} exposes #upload-section anchor`, html.includes('id="upload-section"'));
  }
  for (const file of ['privacy.html', 'terms.html']) {
    const html = read(file);
    const scripts = html.match(/<script\b[^>]*>/g) || [];
    check(`${file} keeps pure static legal rendering (only JSON-LD scripts)`,
      scripts.every((s) => s.includes('application/ld+json')) && !/<script[^>]*src=/.test(html));
  }
  check('paper.html preserves literal href="download.html" for static-pages contract',
    paperTemplate.includes('href="download.html"'));
  check('sw.js bumps to dsmnru-archive-v18 and precaches /support-popup.js and /pdf-utils.js',
    swSrc.includes("dsmnru-archive-v18") && swSrc.includes("'/support-popup.js'") && swSrc.includes("'/pdf-utils.js'"));
}

console.log('\n=== Part 1c: Client paper.js Hydration (Contributor Badge, Direct Download, Report/Takedown) ===');
{
  const dom = new JSDOM(paperTemplate, {
    url: 'https://dsmnru-pyq.netlify.app/pyq/b-tech-3rd-sem-dbms-2024-25',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  w.bootstrap = { Modal: class { show() {} hide() {} dispose() {} static getInstance() { return null; } static getOrCreateInstance() { return new this(); } } };
  w.DSMNRU_API_URL = 'https://api.example.test';
  w.DSMNRU_PYQ_ID = 'pyq_101';
  w.DSMNRU_PYQ_SLUG = 'b-tech-3rd-sem-dbms-2024-25';
  w.ensureFirebase = async () => {};
  w.firebase = {
    auth: () => ({ currentUser: null, onAuthStateChanged: (cb) => { cb(null); return () => {}; } }),
    firestore: () => ({ enablePersistence: async () => {}, collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) }),
  };
  w.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/pyqs/pyq_101')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'pyq_101',
          title: 'DBMS 2024 End Sem Paper',
          course: 'B.Tech',
          semester: '3rd',
          session: '2024-25',
          branch: 'CSE',
          studentName: 'Priya Sharma',
          studentCourse: 'B.Tech CSE',
          studentEmail: 'priya@private.example',
          file: 'https://cdn.example.test/dbms-2024.pdf',
          views: 15,
          type: 'pyq',
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  };
  w.eval(pointsSrc);
  w.eval(docTypesSrc);
  w.eval(paperJsSrc);
  await wait(80);

  const contribPill = w.document.getElementById('paperContributorPill');
  const directBtn = w.document.getElementById('btnDirectDownload');
  const reportBtn = w.document.getElementById('btnReport');
  const infoText = w.document.getElementById('paperInfoList').textContent;
  const lockOverlay = w.document.getElementById('paperLockOverlay');

  check('paper.js renders contributor pill as "Contributed by Priya Sharma {B.Tech CSE}"',
    Boolean(contribPill) && contribPill.textContent.includes('Priya Sharma {B.Tech CSE}'),
    contribPill?.textContent || 'missing');
  check('paper.js never exposes contributor email address in DOM',
    !w.document.body.textContent.includes('priya@private.example'));
  check('paper.js adds contributor row in Paper Information list',
    infoText.includes('Contributor') && infoText.includes('Priya Sharma {B.Tech CSE}'));
  check('paper.js renders safe Direct Download anchor with target="_blank" and rel="noopener noreferrer"',
    Boolean(directBtn)
      && directBtn.getAttribute('href') === 'https://cdn.example.test/dbms-2024.pdf'
      && directBtn.getAttribute('target') === '_blank'
      && directBtn.getAttribute('rel') === 'noopener noreferrer');
  check('paper.js renders "Report Broken Link / Takedown" button',
    Boolean(reportBtn) && reportBtn.textContent.includes('Report Broken Link / Takedown'),
    reportBtn?.textContent || 'missing');
  check('paper.js keeps #paperLockOverlay hidden with zero wall text',
    lockOverlay && lockOverlay.style.display === 'none' && lockOverlay.textContent.trim() === '');
  dom.window.close();
}

console.log('\n=== Part 2: Timed Volunteer & Voluntary Support Popup (10s Mandatory Countdown) ===');
{
  check('support-popup.js defaults to 6000ms trigger delay (within 5–8s window) and 10s countdown',
    supportPopupSrc.includes('DEFAULT_DELAY_MS = 6000')
      && supportPopupSrc.includes('DEFAULT_COUNTDOWN_SECONDS = 10'));
  check('support-popup.js uses in-memory popupDismissedOnThisView and NEVER persists popup state in storage',
    supportPopupSrc.includes('let popupDismissedOnThisView = false')
      && !/sessionStorage\.(set|get)Item/.test(supportPopupSrc)
      && !/localStorage\.setItem\([^)]*(popup|dismiss|support)/i.test(supportPopupSrc));

  function makePopupDom(url, bodyHtml, config = { delayMs: 25, countdownSeconds: 10, tickMs: 18 }) {
    const dom = new JSDOM(`<!doctype html><html><head><meta name="theme-color" content="#0f172a"></head><body>
      <button id="openerFocus" type="button">Trigger focus anchor</button>
      <button id="themeBtn" type="button" data-theme-toggle aria-pressed="false"><i class="fas fa-sun"></i><span class="theme-toggle-label">Light</span></button>
      ${bodyHtml}
    </body></html>`, {
      url,
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    dom.window.DSMNRU_SUPPORT_POPUP_CONFIG = config;
    dom.window.document.getElementById('openerFocus').focus();
    dom.window.eval(supportPopupSrc);
    return dom;
  }

  // Test full 10s countdown & locked dismissal vectors on /pyq/[slug]
  const dom = makePopupDom('https://dsmnru-pyq.netlify.app/pyq/sample-paper-2025', '<main>Paper</main>');
  const w = dom.window;

  check('Popup is NOT visible immediately on page load', !w.DSMNRUSupportPopup.getState().isOpen);
  await wait(40);

  const overlay = w.document.getElementById('dsmnruSupportPopupOverlay');
  const dialog = w.document.getElementById('dsmnruSupportPopupDialog');
  const closeBtn = w.document.getElementById('dsmnruSupportPopupClose');
  const sygilBtn = w.document.getElementById('dsmnruSupportPopupSygilBtn');
  const volunteerBtn = w.document.getElementById('dsmnruSupportPopupVolunteerBtn');

  check('Popup auto-opens after dwell delay',
    w.DSMNRUSupportPopup.getState().isOpen && overlay && !overlay.hidden);
  check('Dialog has accessible role="dialog", aria-modal="true", aria-labelledby & aria-describedby',
    dialog.getAttribute('role') === 'dialog'
      && dialog.getAttribute('aria-modal') === 'true'
      && dialog.getAttribute('aria-labelledby') === 'dsmnruSupportPopupTitle'
      && dialog.getAttribute('aria-describedby') === 'dsmnruSupportPopupDesc');
  check('Headline, +10 points copy, Sygil link & voluntary disclosure match spec',
    w.document.getElementById('dsmnruSupportPopupTitle').textContent.includes('Keep DSMNRU PYQ Free & Growing')
      && w.document.getElementById('dsmnruSupportPopupDesc').textContent.includes('+10 points')
      && sygilBtn.getAttribute('href') === 'https://www.sygil.app/dsmnrupyq/support'
      && sygilBtn.getAttribute('target') === '_blank'
      && sygilBtn.getAttribute('rel') === 'noopener noreferrer'
      && overlay.textContent.includes('100% voluntary contribution on external platform Sygil.'));
  check('Focus moves cleanly inside the dialog on open',
    dialog.contains(w.document.activeElement));
  check('Close button starts disabled displaying "Close in 10s" (or ticked countdown)',
    closeBtn.disabled === true && /^Close in (10|9)s$/.test(closeBtn.textContent),
    closeBtn.textContent);
  check('Secondary "Volunteer & Upload PYQ" CTA starts disabled during countdown',
    volunteerBtn.disabled === true);

  // Attempt all dismissal vectors while countdown > 0
  closeBtn.click();
  overlay.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  volunteerBtn.click();
  check('Close button, backdrop click, Escape key & secondary CTA CANNOT dismiss during countdown',
    w.DSMNRUSupportPopup.getState().isOpen && !overlay.hidden && w.DSMNRUSupportPopup.getState().remainingSeconds > 0);

  // Wait for mandatory 10-step countdown to hit 0
  await wait(240);
  check('At 0s, countdown ends, close button unlocks with "Close ✕" & secondary CTA unlocks',
    w.DSMNRUSupportPopup.getState().remainingSeconds === 0
      && closeBtn.disabled === false
      && closeBtn.textContent === 'Close ✕'
      && volunteerBtn.disabled === false,
    `rem=${w.DSMNRUSupportPopup.getState().remainingSeconds}, text=${closeBtn.textContent}`);

  // Close via Close ✕ button
  closeBtn.click();
  check('Clicking "Close ✕" at 0s closes popup & sets in-memory popupDismissedOnThisView=true',
    !w.DSMNRUSupportPopup.getState().isOpen
      && overlay.hidden === true
      && w.DSMNRUSupportPopup.getState().popupDismissedOnThisView === true);
  check('Focus restored to previously focused element & body overflow cleared on close',
    w.document.activeElement.id === 'openerFocus' && w.document.body.style.overflow === '');
  check('Zero keys written to localStorage or sessionStorage on popup dismissal',
    w.localStorage.length === 0 && w.sessionStorage.length === 0,
    `ls=${w.localStorage.length}, ss=${w.sessionStorage.length}`);

  // Same-page reading stays dismissed
  await wait(50);
  check('Popup remains dismissed while reading the same page',
    !w.DSMNRUSupportPopup.getState().isOpen);

  // Same-page anchor hash (#commentsSection) does NOT re-trigger
  w.location.hash = '#commentsSection';
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  await wait(45);
  check('Same-page anchor hash change does NOT re-trigger dismissed popup',
    !w.DSMNRUSupportPopup.getState().isOpen);

  // SPA navigation via history.pushState to another /pyq/[slug] MUST re-trigger
  w.history.pushState(null, '', '/pyq/another-paper-2025');
  check('SPA pushState to another /pyq/[slug] resets in-memory dismissal flag',
    w.DSMNRUSupportPopup.getState().popupDismissedOnThisView === false);
  await wait(45);
  check('Popup automatically re-triggers after navigating to another /pyq/[slug]',
    w.DSMNRUSupportPopup.getState().isOpen);

  // Close via Escape after countdown completes
  await wait(240);
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  check('Escape key closes popup cleanly once countdown reaches 0',
    !w.DSMNRUSupportPopup.getState().isOpen);

  // Hash-based SPA route (#/pyq/...) re-triggers
  w.location.hash = '#/pyq/hash-paper';
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  await wait(45);
  check('Hash-route change (#/...) resets and re-triggers popup',
    w.DSMNRUSupportPopup.getState().isOpen);

  // Light / Dark theme toggle
  const themeBtn = w.document.getElementById('themeBtn');
  themeBtn.click();
  check('Theme toggle switches document to light mode and persists dsmnru_theme',
    w.document.body.classList.contains('theme-light')
      && w.document.documentElement.getAttribute('data-theme') === 'light'
      && w.localStorage.getItem('dsmnru_theme') === 'light'
      && themeBtn.getAttribute('aria-pressed') === 'true');
  themeBtn.click();
  check('Theme toggle switches back to dark mode',
    w.document.body.classList.contains('theme-dark')
      && w.localStorage.getItem('dsmnru_theme') === 'dark');
  dom.window.close();

  // Verify legacy /paper.html?id=... -> /pyq/<slug> canonical hydration replaceState does NOT cancel popup
  const hydrateDom = makePopupDom(
    'https://dsmnru-pyq.netlify.app/paper.html?id=pyq_42',
    '<main>Paper</main>',
    { delayMs: 30, countdownSeconds: 2, tickMs: 15 }
  );
  await wait(45);
  check('Legacy paper.html opens popup normally', hydrateDom.window.DSMNRUSupportPopup.getState().isOpen);
  hydrateDom.window.history.replaceState(null, '', '/pyq/b-tech-3rd-sem-dbms-2024-25');
  check('Canonical /paper.html -> /pyq/[slug] replaceState does NOT dismiss/double-reset open popup',
    hydrateDom.window.DSMNRUSupportPopup.getState().isOpen);
  hydrateDom.window.close();

  // Verify fresh page load / refresh re-triggers popup
  const refreshDom = makePopupDom(
    'https://dsmnru-pyq.netlify.app/index.html',
    '<section id="upload-section"><input id="upTitle" type="text"></section>',
    { delayMs: 20, countdownSeconds: 2, tickMs: 12 }
  );
  let scrolled = false;
  refreshDom.window.document.getElementById('upload-section').scrollIntoView = (opts) => {
    scrolled = Boolean(opts && opts.behavior === 'smooth');
  };
  await wait(35);
  check('Fresh page load (refresh) automatically shows popup again',
    refreshDom.window.DSMNRUSupportPopup.getState().isOpen);
  await wait(50);
  refreshDom.window.document.getElementById('dsmnruSupportPopupVolunteerBtn').click();
  check('Secondary CTA on index.html dismisses popup & smoothly scrolls to #upload-section after countdown',
    !refreshDom.window.DSMNRUSupportPopup.getState().isOpen && scrolled === true);
  refreshDom.window.close();

  // Verify admin.html never triggers popup
  const adminDom = makePopupDom(
    'https://dsmnru-pyq.netlify.app/admin.html',
    '<main>Admin</main>',
    { delayMs: 15, countdownSeconds: 1, tickMs: 10 }
  );
  await wait(40);
  check('Popup never opens on /admin.html', !adminDom.window.DSMNRUSupportPopup.getState().isOpen);
  adminDom.window.close();
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
