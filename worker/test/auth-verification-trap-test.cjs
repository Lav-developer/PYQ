/**
 * Regression test suite for the email-verification authentication trap fix
 * ("Use different email") and removal of login/verification walls from
 * browsing, searching, filtering, loading more, previewing, and downloading PYQs.
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const WORKER_ORIGIN = 'https://dsmnru-pyq-api.kush210431-cloudflare.workers.dev';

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

function makeBootstrapMock(win) {
  const instances = new WeakMap();
  class Modal {
    constructor(el, config) {
      this._el = el;
      this._config = Object.assign({ backdrop: true, keyboard: true }, config || {});
      this._disposed = false;
      instances.set(el, this);
    }
    show() {
      if (this._disposed) return;
      this._el.classList.add('show');
      this._el.style.display = 'block';
      this._el.setAttribute('aria-modal', 'true');
      this._el.removeAttribute('aria-hidden');
      win.document.body.classList.add('modal-open');
      win.document.body.style.overflow = 'hidden';
      const bd = win.document.createElement('div');
      bd.className = 'modal-backdrop fade show';
      bd.dataset.forModal = this._el.id || '';
      win.document.body.appendChild(bd);
      this._el.dispatchEvent(new win.Event('shown.bs.modal', { bubbles: true }));
    }
    hide() {
      this._el.classList.remove('show');
      this._el.style.display = 'none';
      this._el.setAttribute('aria-hidden', 'true');
      this._el.removeAttribute('aria-modal');
      this._el.dispatchEvent(new win.Event('hidden.bs.modal', { bubbles: true }));
    }
    dispose() {
      this._disposed = true;
      instances.delete(this._el);
    }
    static getInstance(el) {
      return instances.get(el) || null;
    }
    static getOrCreateInstance(el, config) {
      return instances.get(el) || new Modal(el, config);
    }
  }
  return { Modal };
}

function makeMockPyqs(count = 75) {
  const items = [];
  for (let i = 1; i <= count; i++) {
    items.push({
      id: `pyq_${i}`,
      title: i % 2 === 0 ? `B.Com 2nd Sem Accounting ${i} {2024-25}` : `B.Tech 3rd Sem DBMS ${i} {2024-25}`,
      course: i % 2 === 0 ? 'B.Com' : 'B.Tech',
      semester: i % 2 === 0 ? '2nd' : '3rd',
      session: '2024-25',
      branch: '',
      subject: i % 2 === 0 ? 'Accounting' : 'DBMS',
      documentType: 'pyq',
      views: i * 10,
      file: `https://archive.org/download/test/paper_${i}.pdf`,
      file2: `https://catbox.moe/paper_${i}.pdf`,
      slug: `paper-${i}`,
      seoSlug: `paper-${i}`,
      createdAt: '2025-01-10T00:00:00Z',
    });
  }
  return items;
}

function bootIndexEnv(options = {}) {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const pointsSrc = fs.readFileSync(path.join(ROOT, 'points.js'), 'utf8');
  const docTypesSrc = fs.readFileSync(path.join(ROOT, 'document-types.js'), 'utf8');
  const scriptSrc = fs.readFileSync(path.join(ROOT, 'script.js'), 'utf8');

  const dom = new JSDOM(html, {
    url: 'http://localhost:8000/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.DSMNRU_API_URL = WORKER_ORIGIN;
  window.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.scrollTo = () => {};
  window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  window.open = (url) => { window.__openedUrls.push(url); return {}; };
  window.__openedUrls = [];
  window.bootstrap = makeBootstrapMock(window);

  let swalCalls = [];
  let swalClosed = 0;
  window.Swal = {
    fire: async (arg) => {
      swalCalls.push(arg);
      return { isConfirmed: false, isDismissed: true };
    },
    close: () => { swalClosed++; },
  };

  const dataset = makeMockPyqs(75);
  const requestedUrls = [];
  window.fetch = async (url) => {
    const raw = String(url);
    requestedUrls.push(raw);
    const u = new URL(raw, 'http://localhost:8000');
    if (u.pathname === '/api/pyqs') {
      const page = Number(u.searchParams.get('page') || 1);
      const limit = Number(u.searchParams.get('limit') || 20);
      const start = (page - 1) * limit;
      return new Response(JSON.stringify({
        items: dataset.slice(start, start + limit),
        total: dataset.length,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(dataset.length / limit)),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.pathname === '/api/pyqs/search') {
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const q = (u.searchParams.get('q') || '').toLowerCase();
      const course = norm(u.searchParams.get('course') || '');
      const filtered = dataset.filter(item =>
        (!q || item.title.toLowerCase().includes(q) || item.course.toLowerCase().includes(q))
        && (!course || norm(item.course) === course)
      );
      return new Response(JSON.stringify({
        items: filtered.slice(0, 20),
        total: filtered.length,
        page: 1,
        limit: 20,
        totalPages: 1,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.pathname === '/api/homepage') {
      return new Response(JSON.stringify({
        recent: dataset.slice(0, 6),
        trending: dataset.slice(0, 6),
        courseCounts: [{ course: 'B.Com', count: 17 }, { course: 'B.Tech', count: 18 }],
        stats: { totalPyqs: dataset.length, totalCourses: 2 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.pathname === '/api/contributors') {
      return new Response(JSON.stringify({ contributors: [], items: [], total: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.pathname === '/api/stats') {
      return new Response(JSON.stringify({ totalPyqs: dataset.length, totalCourses: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.pathname === '/courses.json') {
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const state = {
    currentUser: null,
    authListeners: [],
    signOutCalls: 0,
    firestoreSetCalls: [],
    firestoreDeleteCalls: [],
    rewardReads: 0,
    shouldFailProfileDelete: Boolean(options.shouldFailProfileDelete),
    fireAuthDuringSignOut: Boolean(options.fireAuthDuringSignOut),
  };

  const authObj = {
    get currentUser() { return state.currentUser; },
    onAuthStateChanged(cb) {
      state.authListeners.push(cb);
      return () => {};
    },
    async signOut() {
      state.signOutCalls++;
      // Simulate Firebase emitting stale user event mid-reset if requested
      if (state.fireAuthDuringSignOut && state.currentUser) {
        const stale = state.currentUser;
        state.authListeners.forEach(fn => fn(stale));
      }
      state.currentUser = null;
      state.authListeners.forEach(fn => fn(null));
    },
  };

  const firestoreObj = {
    enablePersistence() { return Promise.resolve(); },
    collection(name) {
      return {
        doc(id) {
          return {
            async get() {
              if (name === 'reward_accounts') state.rewardReads++;
              return { exists: false, data: () => ({}) };
            },
            async set(data, opts) {
              state.firestoreSetCalls.push({ name, id, data, opts });
            },
            async delete() {
              state.firestoreDeleteCalls.push({ name, id });
              if (state.shouldFailProfileDelete) {
                throw new Error('Missing or insufficient permissions');
              }
            },
          };
        },
        where() { return this; },
        orderBy() { return this; },
        limit() { return this; },
        async get() { return { docs: [], empty: true, forEach() {} }; },
      };
    },
  };

  const fbFn = Object.assign(() => ({}), {
    apps: [{ name: '[DEFAULT]' }],
    initializeApp() { return fbFn.apps[0]; },
    auth: Object.assign(() => authObj, { GoogleAuthProvider: function() {} }),
    firestore: Object.assign(() => firestoreObj, {
      FieldValue: {
        increment: (n) => ({ __inc: n }),
        serverTimestamp: () => ({ __ts: true }),
      },
    }),
  });
  window.firebase = fbFn;

  window.eval(pointsSrc);
  window.eval(docTypesSrc);
  window.eval(scriptSrc);

  return {
    dom,
    window,
    state,
    requestedUrls,
    swalCalls,
    getSwalClosed: () => swalClosed,
  };
}

function bootPaperEnv() {
  const html = fs.readFileSync(path.join(ROOT, 'paper.html'), 'utf8');
  const docTypesSrc = fs.readFileSync(path.join(ROOT, 'document-types.js'), 'utf8');
  const scriptSrc = fs.readFileSync(path.join(ROOT, 'script.js'), 'utf8');
  const paperSrc = fs.readFileSync(path.join(ROOT, 'paper.js'), 'utf8');

  const dom = new JSDOM(html, {
    url: 'http://localhost:8000/paper.html?id=pyq_42',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.DSMNRU_API_URL = WORKER_ORIGIN;
  window.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.scrollTo = () => {};
  window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  window.bootstrap = makeBootstrapMock(window);
  window.Swal = {
    fire: async () => ({ isConfirmed: false }),
    close: () => {},
  };

  const paperDoc = {
    id: 'pyq_42',
    title: 'B.Tech 3rd Sem DBMS {2024-25}',
    file: 'https://archive.org/download/test/paper_42.pdf',
    file2: 'https://catbox.moe/paper_42.pdf',
    course: 'B.Tech',
    semester: '3rd',
    session: '2024-25',
    views: 10,
    seoSlug: 'b-tech-3rd-sem-dbms-2024-25',
    createdAt: '2025-01-15T00:00:00Z',
  };

  window.fetch = async (url) => {
    const u = new URL(String(url), 'http://localhost:8000');
    if (u.pathname === '/api/pyqs/pyq_42') {
      return new Response(JSON.stringify(paperDoc), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.pathname === '/api/pyqs/search') {
      return new Response(JSON.stringify({ items: [], total: 0, page: 1, limit: 12, totalPages: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const state = {
    currentUser: null,
    authListeners: [],
    firestoreWrites: 0,
    signOutCalls: 0,
  };
  const authObj = {
    get currentUser() { return state.currentUser; },
    onAuthStateChanged(cb) {
      state.authListeners.push(cb);
      return () => {};
    },
    async signOut() {
      state.signOutCalls++;
      state.currentUser = null;
      state.authListeners.forEach(fn => fn(null));
    },
  };
  const firestoreObj = {
    enablePersistence() { return Promise.resolve(); },
    collection() {
      return {
        doc() {
          return {
            async get() { return { exists: false, data: () => ({}) }; },
            async set() { state.firestoreWrites++; },
            async delete() {},
          };
        },
        where() { return this; },
        orderBy() { return this; },
        limit() { return this; },
        async get() { return { docs: [], empty: true, forEach() {} }; },
      };
    },
  };
  window.firebase = Object.assign(() => ({}), {
    apps: [{ name: '[DEFAULT]' }],
    initializeApp() { return window.firebase.apps[0]; },
    auth: Object.assign(() => authObj, { GoogleAuthProvider: function() {} }),
    firestore: Object.assign(() => firestoreObj, {
      FieldValue: { increment: (n) => ({ __inc: n }), serverTimestamp: () => ({ __ts: true }) },
    }),
  });

  window.eval(docTypesSrc);
  window.eval(scriptSrc);
  window.eval(paperSrc);

  return { dom, window, state };
}

async function run() {
  console.log('\n🔓 Auth Verification Trap & Free PYQ Browsing Regression Suite\n');

  // 1. Static HTML audit across all 5 account pages
  console.log('1. Static modal markup across all 5 account HTML pages');
  const pages = ['index.html', 'paper.html', 'contributors.html', 'links.html', 'tools.html'];
  for (const file of pages) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    const modal = doc.getElementById('emailVerificationModal');
    check(`${file}: #emailVerificationModal exists`, Boolean(modal));
    check(`${file}: #emailVerificationModal is NOT backdrop-static`, modal && modal.getAttribute('data-bs-backdrop') !== 'static');
    check(`${file}: #emailVerificationModal does NOT block Escape key`, modal && modal.getAttribute('data-bs-keyboard') !== 'false');
    const closeBtn = modal && modal.querySelector('.btn-close');
    check(`${file}: #emailVerificationModal has visible close button`, Boolean(closeBtn));
    const switchBtn = modal && modal.querySelector('[data-action="use-different-email"]');
    check(
      `${file}: "Use different email" has inline onclick + data-action + type="button"`,
      Boolean(switchBtn)
        && switchBtn.getAttribute('type') === 'button'
        && /logoutAndChangeEmail/.test(switchBtn.getAttribute('onclick') || '')
    );
    const dismissBtn = modal && modal.querySelector('button[data-action="dismiss-verification"]:not(.btn-close)');
    check(`${file}: has "Continue browsing" dismiss button`, Boolean(dismissBtn));
    check(`${file}: has #signupModal, #signupForm, and #signupEmail`,
      Boolean(doc.getElementById('signupModal') && doc.getElementById('signupForm') && doc.getElementById('signupEmail')));
  }

  const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  check('styles.css: .swal2-container raised above modal/overlay stack (z-index: 2000)', /\.swal2-container\s*\{[^}]*z-index:\s*2000/.test(css));

  // 2. Unauthenticated browsing, searching, filtering, Load More, and preview on index.html
  console.log('\n2. Free PYQ access when logged out (index.html)');
  {
    const { window, state, requestedUrls } = bootIndexEnv();
    await new Promise(r => setTimeout(r, 250));

    const initialCards = window.document.querySelectorAll('#pyqList .pyq-item').length;
    check('logged-out visitor gets initial PYQ cards', initialCards > 0, `got ${initialCards}`);

    // Load More without login
    const loadMoreBtn = window.document.getElementById('loadMoreBtn');
    check('logged-out visitor sees Load More button', loadMoreBtn.style.display !== 'none', `display=${loadMoreBtn.style.display}`);
    loadMoreBtn.click();
    await new Promise(r => setTimeout(r, 250));
    const afterMore = window.document.querySelectorAll('#pyqList .pyq-item').length;
    check('logged-out Load More loads additional papers without login wall', afterMore > initialCards, `initial=${initialCards}, after=${afterMore}`);
    check('logged-out Load More does NOT open #searchGateModal', !window.document.getElementById('searchGateModal').classList.contains('show'));

    // Search & filter without login
    requestedUrls.length = 0;
    window.document.getElementById('searchInput').value = 'B.Com';
    await window.performSearch();
    await new Promise(r => setTimeout(r, 200));
    check('logged-out search queries /api/pyqs/search', requestedUrls.some(u => u.includes('/api/pyqs/search?')));
    const searchCount = window.document.querySelectorAll('#pyqList .pyq-item').length;
    check('logged-out search renders results', searchCount > 0, `got ${searchCount}, html=${(window.document.getElementById('pyqList').textContent || '').slice(0, 80)}`);
    check('logged-out search does NOT open #searchGateModal', !window.document.getElementById('searchGateModal').classList.contains('show'));

    // Preview PDF without login
    await window.openPyqDocument('pyq_1', 'https://archive.org/download/test/paper_1.pdf', 'DBMS Paper');
    check('logged-out openPyqDocument opens #pdfModal without login wall', window.document.getElementById('pdfModal').classList.contains('show'));
    check('logged-out openPyqDocument skips Firestore view write (no permission error)', state.firestoreSetCalls.length === 0);

    // Request PYQ modal without login
    window.openRequestPyqModal();
    check('logged-out Request PYQ modal opens freely', window.document.getElementById('requestPyqModal').classList.contains('show'));
  }

  // 3. Unverified user browsing + account-linked gates + dismiss without re-open loop
  console.log('\n3. Unverified password user: free browsing, dismissible prompt, account-linked gates');
  {
    const { window, state } = bootIndexEnv();
    await window.ensureFirebase();
    await new Promise(r => setTimeout(r, 100));

    const unverifiedUser = {
      uid: 'unverified-uid-1',
      email: 'typo@example.com',
      emailVerified: false,
      displayName: 'Student',
      providerData: [{ providerId: 'password' }],
      reload: async () => {},
      delete: async () => {},
    };
    state.currentUser = unverifiedUser;
    state.authListeners.forEach(fn => fn(unverifiedUser));
    await new Promise(r => setTimeout(r, 100));

    const verifyModal = window.document.getElementById('emailVerificationModal');
    check('onAuthStateChanged(unverified) does NOT auto-trap with #emailVerificationModal', !verifyModal.classList.contains('show'));
    check('onAuthStateChanged(unverified) does NOT create blocking overlay', !window.document.getElementById('verificationBlockOverlay'));

    // Search while unverified
    window.document.getElementById('searchInput').value = 'DBMS';
    await window.performSearch();
    await new Promise(r => setTimeout(r, 100));
    check('unverified user can search PYQs freely', window.document.querySelectorAll('#pyqList .pyq-item').length > 0);
    check('unverified search does NOT pop #emailVerificationModal', !verifyModal.classList.contains('show'));

    // Account-linked action #1: rewards card requires verification & does not read/claim reward_accounts
    await window.eval('loadProfileRewards()');
    check('unverified loadProfileRewards does NOT query/link reward_accounts', state.rewardReads === 0);
    check('unverified rewards card shows Verify now + Use different email prompt',
      /Verify your email/i.test(window.document.getElementById('profilePointsHistory').textContent || ''));

    // Account-linked action #2: saving profile details prompts verification
    state.firestoreSetCalls.length = 0;
    window.document.getElementById('profileName').value = 'Updated Name';
    window.document.getElementById('profileForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 50));
    check('saving #profileForm while unverified opens dismissible #emailVerificationModal', verifyModal.classList.contains('show'));
    check('saving #profileForm while unverified does NOT write profile to Firestore', state.firestoreSetCalls.length === 0, `writes=${state.firestoreSetCalls.length}`);

    // Dismiss via "Continue browsing free" — wait 350ms (> old 200ms re-open trap!)
    const dismissBtn = verifyModal.querySelector('button[data-action="dismiss-verification"]:not(.btn-close)');
    dismissBtn.click();
    await new Promise(r => setTimeout(r, 350));
    check('dismissing verification hides #emailVerificationModal permanently (no 200ms re-open loop)', !verifyModal.classList.contains('show'));
    check('dismissing removes .modal-backdrop & body.modal-open lock',
      window.document.querySelectorAll('.modal-backdrop').length === 0
      && !window.document.body.classList.contains('modal-open'));
  }

  // 4. "Use different email" happy path — immediate cleanup, __isResettingAuth guard, delete + signOut, focus #signupEmail
  console.log('\n4. logoutAndChangeEmail() happy path & mid-reset guard');
  {
    const { window, state, swalCalls, getSwalClosed } = bootIndexEnv({ fireAuthDuringSignOut: true });
    await window.ensureFirebase();
    await new Promise(r => setTimeout(r, 80));

    let resolveDelete;
    const deleteDeferred = new Promise(res => { resolveDelete = res; });
    let deleteCalls = 0;

    const unverifiedUser = {
      uid: 'unverified-uid-2',
      email: 'wrong@example.com',
      emailVerified: false,
      displayName: 'Wrong Email',
      providerData: [{ providerId: 'password' }],
      reload: async () => {},
      delete: () => {
        deleteCalls++;
        return deleteDeferred;
      },
    };
    state.currentUser = unverifiedUser;
    state.authListeners.forEach(fn => fn(unverifiedUser));
    await new Promise(r => setTimeout(r, 60));

    // Seed storage keys including consent key (consent MUST be preserved!)
    window.localStorage.setItem('dsmnru_consent_v1', '{"version":"1.0","analytics":false}');
    window.localStorage.setItem('pendingVerificationEmail', 'wrong@example.com');
    window.sessionStorage.setItem('dsmnru_pending_verification', '1');
    window.sessionStorage.setItem('dsmnru_verify_dismissed_uid', 'unverified-uid-2');

    // Open modal AND inject legacy custom overlay to ensure both get wiped immediately
    window.showEmailVerificationPrompt({ force: true });
    const fakeOverlay = window.document.createElement('div');
    fakeOverlay.id = 'verificationBlockOverlay';
    fakeOverlay.style.display = 'flex';
    window.document.body.appendChild(fakeOverlay);

    // Click button via delegated listener (and simulate inline onclick firing on the SAME event)
    const switchBtn = window.document.getElementById('useDifferentEmailBtn');
    const clickEv = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    const pendingPromise = window.logoutAndChangeEmail(clickEv);
    // Simulate duplicate delegated listener receiving the same event
    switchBtn.dispatchEvent(clickEv);

    // Synchronous checks BEFORE delete() resolves!
    check('window.__isResettingAuth is true immediately upon click', window.__isResettingAuth === true);
    check('#emailVerificationModal hides immediately before network finishes',
      !window.document.getElementById('emailVerificationModal').classList.contains('show'));
    check('#verificationBlockOverlay hides immediately before network finishes',
      fakeOverlay.style.display === 'none');
    check('orphaned .modal-backdrop removed immediately',
      window.document.querySelectorAll('.modal-backdrop').length === 0);
    check('body.modal-open lock cleared immediately',
      !window.document.body.classList.contains('modal-open') && window.document.body.style.overflow === '');
    check('no blocking Swal confirmation dialog traps user', swalCalls.length === 0);
    check('Swal.close() invoked to clear any open toast/dialog', getSwalClosed() >= 1);

    // Trigger onAuthStateChanged mid-reset — must NOT re-open verification modal
    state.authListeners.forEach(fn => fn(unverifiedUser));
    check('mid-reset onAuthStateChanged does NOT re-open verification UI',
      !window.document.getElementById('emailVerificationModal').classList.contains('show'));

    // Now finish user.delete()
    resolveDelete();
    await pendingPromise;
    await new Promise(r => setTimeout(r, 180));

    check('user.delete() ran exactly once (no double invocation)', deleteCalls === 1, `got ${deleteCalls}`);
    check('auth.signOut() ran unconditionally', state.signOutCalls === 1, `got ${state.signOutCalls}`);
    check('pending verification localStorage/sessionStorage cleared',
      window.localStorage.getItem('pendingVerificationEmail') === null
      && window.sessionStorage.getItem('dsmnru_pending_verification') === null
      && window.sessionStorage.getItem('dsmnru_verify_dismissed_uid') === null);
    check('DPDP consent key dsmnru_consent_v1 preserved',
      window.localStorage.getItem('dsmnru_consent_v1') === '{"version":"1.0","analytics":false}');
    check('window.__isResettingAuth reset back to false', window.__isResettingAuth === false);
    check('#signupModal opened cleanly after reset',
      window.document.getElementById('signupModal').classList.contains('show'));
    check('#signupEmail focused after reset',
      window.document.activeElement === window.document.getElementById('signupEmail'));
  }

  // 5. "Use different email" failure path: auth/requires-recent-login + Firestore delete error
  console.log('\n5. logoutAndChangeEmail() when user.delete() throws auth/requires-recent-login');
  {
    const { window, state, swalCalls } = bootIndexEnv({ shouldFailProfileDelete: true });
    await window.ensureFirebase();
    await new Promise(r => setTimeout(r, 60));

    const err = new Error('This operation is sensitive and requires recent authentication.');
    err.code = 'auth/requires-recent-login';
    const staleUser = {
      uid: 'stale-uid-3',
      email: 'stale@example.com',
      emailVerified: false,
      displayName: 'Stale',
      providerData: [{ providerId: 'password' }],
      reload: async () => {},
      delete: async () => { throw err; },
    };
    state.currentUser = staleUser;
    state.authListeners.forEach(fn => fn(staleUser));
    await new Promise(r => setTimeout(r, 50));

    window.localStorage.setItem('dsmnruPendingVerification', 'stale@example.com');
    window.showEmailVerificationPrompt({ force: true });

    let threw = false;
    try {
      await window.logoutAndChangeEmail();
    } catch (e) {
      threw = true;
    }
    await new Promise(r => setTimeout(r, 180));

    check('does NOT throw when Firestore & user.delete() both reject', !threw);
    check('auth.signOut() STILL executed inside finally', state.signOutCalls === 1, `got ${state.signOutCalls}`);
    check('pending verification key STILL cleared', window.localStorage.getItem('dsmnruPendingVerification') === null);
    check('no blocking error Swal traps user', swalCalls.length === 0);
    check('verification modal stays hidden', !window.document.getElementById('emailVerificationModal').classList.contains('show'));
    check('window.__isResettingAuth reset back to false', window.__isResettingAuth === false);
    check('#signupModal opens and focuses #signupEmail even after auth/requires-recent-login',
      window.document.getElementById('signupModal').classList.contains('show')
      && window.document.activeElement === window.document.getElementById('signupEmail'));
  }

  // 6. Null currentUser & delegated listener without inline onclick
  console.log('\n6. Null auth.currentUser safety & delegated JS listener (no inline onclick)');
  {
    const { window, state } = bootIndexEnv();
    await window.ensureFirebase();
    await new Promise(r => setTimeout(r, 60));

    const dynamicBtn = window.document.createElement('button');
    dynamicBtn.type = 'button';
    dynamicBtn.setAttribute('data-action', 'use-different-email');
    dynamicBtn.textContent = 'Use different email';
    window.document.body.appendChild(dynamicBtn);

    let threw = false;
    try {
      dynamicBtn.click();
      await new Promise(r => setTimeout(r, 200));
    } catch (e) {
      threw = true;
    }
    check('delegated click works with auth.currentUser === null without crashing', !threw);
    check('signOut() still invoked via delegated listener', state.signOutCalls === 1, `got ${state.signOutCalls}`);
    check('#signupModal opens via delegated listener', window.document.getElementById('signupModal').classList.contains('show'));
    check('window.__isResettingAuth is false after null-user reset', window.__isResettingAuth === false);
  }

  // 7. paper.html + paper.js: unlocked preview/download + comment gate + clean email reset
  console.log('\n7. paper.html + paper.js free preview/download & verification trap fix');
  {
    const { window, state } = bootPaperEnv();
    await new Promise(r => setTimeout(r, 150));

    const lockOverlay = window.document.getElementById('paperLockOverlay');
    const paperContent = window.document.getElementById('paperContent');
    check('paper.html logged-out: #paperLockOverlay stays hidden', lockOverlay.style.display === 'none');
    check('paper.html logged-out: #paperContent is NOT locked/blurred', !paperContent.classList.contains('locked'));
    check('paper.html logged-out: _paperRequiresLogin() returns false', window._paperRequiresLogin() === false);

    // Preview button works without login
    const previewBtn = window.document.getElementById('btnPreviewPrimary');
    check('paper.html: primary preview button rendered', Boolean(previewBtn));
    previewBtn.click();
    check('paper.html logged-out: clicking Preview opens #pdfModal freely',
      window.document.getElementById('pdfModal').classList.contains('show'));
    check('paper.html logged-out: optimistic view increments without Firestore write',
      window.document.getElementById('infoViews').textContent === '11' && state.firestoreWrites === 0);

    // Download helper works without login
    window.handleDownloadClick('pyq_42');
    check('paper.html logged-out: handleDownloadClick increments view without wall or Firestore write',
      window.document.getElementById('infoViews').textContent === '12' && state.firestoreWrites === 0);

    // Unverified user on paper.html does NOT get trapped on auth state change
    await window.ensureFirebase();
    const unverifiedUser = {
      uid: 'paper-unverified-1',
      email: 'paper-typo@example.com',
      emailVerified: false,
      displayName: 'Paper Student',
      providerData: [{ providerId: 'password' }],
      reload: async () => {},
      delete: async () => { const e = new Error('network'); e.code = 'auth/network-request-failed'; throw e; },
    };
    state.currentUser = unverifiedUser;
    state.authListeners.forEach(fn => fn(unverifiedUser));
    await new Promise(r => setTimeout(r, 80));

    check('paper.html unverified: #emailVerificationModal NOT auto-opened',
      !window.document.getElementById('emailVerificationModal').classList.contains('show'));
    check('paper.html unverified: #paperVerificationBlock NOT shown',
      !window.document.getElementById('paperVerificationBlock'));

    // Posting a comment IS an account-linked action → opens verification prompt
    window.document.getElementById('commentText').value = 'Great question paper!';
    window.document.getElementById('commentForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 50));
    check('paper.html unverified: posting comment opens #emailVerificationModal',
      window.document.getElementById('emailVerificationModal').classList.contains('show'));

    // Clicking "Use different email" on paper.html exits cleanly even when delete() fails
    window.document.getElementById('useDifferentEmailBtn').click();
    await new Promise(r => setTimeout(r, 200));
    check('paper.html: Use different email hides #emailVerificationModal',
      !window.document.getElementById('emailVerificationModal').classList.contains('show'));
    check('paper.html: Use different email signs out despite delete() network error',
      state.signOutCalls === 1, `got ${state.signOutCalls}`);
    check('paper.html: Use different email opens #signupModal focused on #signupEmail',
      window.document.getElementById('signupModal').classList.contains('show')
      && window.document.activeElement === window.document.getElementById('signupEmail'));
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

run().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
