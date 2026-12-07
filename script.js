// ===== FIREBASE — LAZY CORE LOADER (performance) =====
// Public browsing (PYQ list, search, filters, paper reading) needs no
// Firebase at all — that data comes from the Worker API. The Firebase SDKs
// are therefore NOT loaded via <script> tags anymore: this loader injects
// them lazily, during browser idle time / on first user interaction, and
// every authenticated feature awaits `ensureFirebase()` first. Anonymous
// visitors never pay the ~270 KB Firebase parse/compile cost.
const firebaseConfig = {
    apiKey: "AIzaSyBRlsk-knQs-AMlaTFxlneBMTwlSfwyFaQ",
    authDomain: "dsmnru-data.firebaseapp.com",
    projectId: "dsmnru-data",
    storageBucket: "dsmnru-data.firebasestorage.app",
    messagingSenderId: "62250453477",
    appId: "1:62250453477:web:087c07403e4fead220470c",
    measurementId: "G-VL6V3T96YX"
};

const FIREBASE_CORE_SRCS = [
    'https://www.gstatic.com/firebasejs/9.22.1/firebase-app-compat.js',
    'https://www.gstatic.com/firebasejs/9.22.1/firebase-auth-compat.js'
];
const FIRESTORE_SRC = 'https://www.gstatic.com/firebasejs/9.22.1/firebase-firestore-compat.js';

function _loadExternalScript(src) {
    return new Promise((resolve, reject) => {
        const existing = document.querySelector('script[src="' + src + '"]');
        if (existing) {
            if (existing.dataset.loaded === 'true') return resolve();
            existing.addEventListener('load', resolve);
            existing.addEventListener('error', () => reject(new Error('Failed to load ' + src)));
            return;
        }
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.dataset.loaded = 'false';
        script.onload = () => { script.dataset.loaded = 'true'; resolve(); };
        script.onerror = () => reject(new Error('Failed to load ' + src));
        document.head.appendChild(script);
    });
}

let firebaseCorePromise = null;
let auth = null;
let authListenerInstalled = false;

// Loads firebase-app + firebase-auth and initializes the app. Resolves with
// the global `firebase` namespace. Safe to call repeatedly (cached).
function ensureFirebase() {
    // Already available (lazy scripts finished, an inline tag provided it, or
    // a test/mock environment pre-populated the global).
    if (typeof firebase !== 'undefined' && firebase.initializeApp) {
        if (!firebase.apps || !firebase.apps.length) {
            try { firebase.initializeApp(firebaseConfig); } catch (e) { /* already initialized */ }
        }
        _setupAuthStateListener();
        return Promise.resolve(firebase);
    }
    if (firebaseCorePromise) return firebaseCorePromise;

    firebaseCorePromise = (async () => {
        for (const src of FIREBASE_CORE_SRCS) {
            // eslint-disable-next-line no-await-in-loop
            await _loadExternalScript(src);
        }
        if (!firebase.apps.length) {
            firebase.initializeApp(firebaseConfig);
        }
        _setupAuthStateListener();
        return firebase;
    })().catch((err) => {
        firebaseCorePromise = null;
        throw err;
    });

    return firebaseCorePromise;
}
window.ensureFirebase = ensureFirebase;

// Firestore is a separate, even larger bundle — only loaded for an
// authenticated/write feature (profile, comments, uploads, view increments).
let db = null;
let firestoreLoadPromise = null;

function configureFirestore() {
    if (!db && typeof firebase !== 'undefined' && firebase.firestore) {
        db = firebase.firestore();
        // Expose cross-script so lazily-loaded modules (paper.js) share the
        // same Firestore instance after ensureFirestore() resolves.
        window.db = db;
        db.enablePersistence({ synchronizeTabs: true }).catch((error) => {
            if (error.code !== 'failed-precondition' && error.code !== 'unimplemented') {
                console.warn('Firestore persistence unavailable:', error.message);
            }
        });
    }
    return db;
}

function ensureFirestore() {
    return ensureFirebase().then(() => {
        if (configureFirestore()) return db;
        if (firestoreLoadPromise) return firestoreLoadPromise;

        firestoreLoadPromise = _loadExternalScript(FIRESTORE_SRC)
            .then(() => {
                if (configureFirestore()) return db;
                throw new Error('Firestore did not initialize');
            })
            .catch((err) => {
                firestoreLoadPromise = null;
                throw err;
            });
        return firestoreLoadPromise;
    });
}
window.ensureFirestore = ensureFirestore;

// Kick off the core SDK during idle time so a returning signed-in visitor's
// session is restored without waiting for a click, while staying completely
// off the first-paint critical path for anonymous visitors.
function _preloadFirebaseSoon() {
    const start = () => { ensureFirebase().catch(() => { /* offline */ }); };
    if (typeof window !== 'undefined' && window.requestIdleCallback) {
        window.requestIdleCallback(start, { timeout: 3000 });
    } else {
        setTimeout(start, 1500);
    }
}
// First interaction also triggers the load (login click, typing, touch, etc.).
['pointerdown', 'keydown', 'focusin'].forEach((evt) => {
    window.addEventListener(evt, () => ensureFirebase().catch(() => {}), { once: true, passive: true });
});


// SweetAlert is only used after a login, profile, upload or feedback action.
// Keep the notification UI, but do not parse it for an anonymous archive visit.
let sweetAlertLoadPromise = null;
function ensureSweetAlert() {
    if (window.Swal && typeof window.Swal.fire === 'function') return Promise.resolve(window.Swal);
    if (sweetAlertLoadPromise) return sweetAlertLoadPromise;
    sweetAlertLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/sweetalert2@11';
        script.async = true;
        script.onload = () => resolve(window.Swal);
        script.onerror = () => reject(new Error('Unable to load notifications'));
        document.head.appendChild(script);
    });
    return sweetAlertLoadPromise;
}
function showAlert(...args) {
    return ensureSweetAlert().then(Swal => Swal.fire(...args));
}

// ===== API CONFIGURATION (Cloudflare Worker) =====
// Public data (PYQs, search, contributors, homepage) now comes from the
// Cloudflare Worker API — never from direct full-collection Firestore reads.
// The browser still talks to Firestore directly ONLY for user-scoped data:
// auth/profile, comments, feedback, uploads, and view increments.
//
// Set the Worker URL via window.DSMNRU_API_URL (see index.html/paper.html)
// or via a Netlify `_redirects` proxy of `/api/*` to the Worker.
//
// window.DSMNRU_API_URL is the Worker *origin* (no /api). Worker routes all
// live under `/api/...`, so we append `/api` here. Without that, search
// hits `/pyqs/search` which the Worker treats as GET /pyqs/:id ("search")
// instead of the search endpoint — the list can still work via a `/pyqs`
// alias while search/filter hang or 404 forever.
function resolveApiBaseUrl(raw) {
    const configured = (raw == null ? '' : String(raw)).trim();
    if (!configured) return '/api';
    const base = configured.replace(/\/+$/, '');
    return /\/api$/i.test(base) ? base : base + '/api';
}
const API_BASE_URL = resolveApiBaseUrl(
    (typeof window !== 'undefined' && window.DSMNRU_API_URL) ? window.DSMNRU_API_URL : ''
);

function buildApiUrl(path, params) {
    const cleanPath = path.charAt(0) === '/' ? path : '/' + path;
    const filtered = {};
    if (params) {
        Object.keys(params).forEach(function(key) {
            const value = params[key];
            if (value !== undefined && value !== null && value !== '') {
                filtered[key] = String(value);
            }
        });
    }
    const query = Object.keys(filtered).length ? ('?' + new URLSearchParams(filtered).toString()) : '';
    return API_BASE_URL.replace(/\/+$/, '') + cleanPath + query;
}

if (typeof window !== 'undefined') {
    window.resolveApiBaseUrl = resolveApiBaseUrl;
    window.buildApiUrl = buildApiUrl;
    window.DSMNRU_RESOLVED_API_BASE = API_BASE_URL;
}

async function apiGet(path, params, options) {
    const url = buildApiUrl(path, params);
    const opts = options || {};
    const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 20000;
    const controller = new AbortController();
    const onAbort = function() {
        try { controller.abort(); } catch (e) { /* ignore */ }
    };
    if (opts.signal) {
        if (opts.signal.aborted) {
            const aborted = new Error('Search request was cancelled');
            aborted.name = 'AbortError';
            throw aborted;
        }
        opts.signal.addEventListener('abort', onAbort);
    }
    const timeoutId = setTimeout(onAbort, timeoutMs);
    try {
        const res = await fetch(url, {
            headers: { 'Accept': 'application/json' },
            signal: controller.signal
        });
        if (!res.ok) {
            let detail = '';
            try {
                const errBody = await res.json();
                if (errBody && errBody.error) detail = errBody.error;
            } catch (parseErr) { /* ignore non-JSON error bodies */ }
            console.error('API error', res.status, path, detail || '');
            const error = new Error(detail || ('API error ' + res.status));
            error.status = res.status;
            throw error;
        }
        return await res.json();
    } catch (err) {
        if (err && err.name === 'AbortError') {
            const aborted = new Error('Search request was cancelled');
            aborted.name = 'AbortError';
            throw aborted;
        }
        console.error('API request failed:', path, err && err.message);
        throw err;
    } finally {
        clearTimeout(timeoutId);
        if (opts.signal) {
            opts.signal.removeEventListener('abort', onAbort);
        }
    }
}

// Paginated PYQ list from the Worker (page/limit/sort/filters)
async function fetchPyqsPage(page, limit, sort) {
    return apiGet('/pyqs', { page: String(page), limit: String(limit), sort: sort || 'newest' });
}

// Server-side search over the Worker's KV-cached search index
async function searchPyqs(params, options) {
    return apiGet('/pyqs/search', params, options);
}

// Single PYQ full document (includes file/server URLs)
async function fetchPyqById(id) {
    return apiGet('/pyqs/' + encodeURIComponent(id));
}

// List/search responses include a collision-safe canonical slug. Keep the
// legacy detail URL as a fallback while an old Worker index is being upgraded.
function getPyqDetailsUrl(pyq) {
    const slug = pyq && typeof pyq.slug === 'string' ? pyq.slug.trim() : '';
    if (/^[a-z0-9][a-z0-9_-]*$/i.test(slug)) {
        return '/pyq/' + encodeURIComponent(slug);
    }
    return '/paper.html?id=' + encodeURIComponent((pyq && pyq.id) || '');
}

// Contributors list (KV-cached, long TTL)
async function fetchContributors() {
    return apiGet('/contributors');
}

// Homepage summary: recent, trending, course counts, stats
async function fetchHomepage() {
    return apiGet('/homepage');
}

// Aggregated stats
async function fetchStats() {
    return apiGet('/stats');
}

// ===== CLIENT CACHE FOR API RESPONSES =====
// The Worker + Cloudflare KV/edge cache already serve most traffic with zero
// Firestore reads. This small session cache just avoids repeat API calls
// within a single page session. It never stores the full collection.
const API_SESSION_CACHE = {};
const API_SESSION_TTL_MS = 2 * 60 * 1000; // 2 minutes

function getApiSessionCache(key) {
    const entry = API_SESSION_CACHE[key];
    if (entry && Date.now() - entry.t < API_SESSION_TTL_MS) {
        return entry.data;
    }
    return null;
}

function setApiSessionCache(key, data) {
    try {
        API_SESSION_CACHE[key] = { data, t: Date.now() };
        // keep the in-memory map small
        const keys = Object.keys(API_SESSION_CACHE);
        if (keys.length > 50) {
            delete API_SESSION_CACHE[keys[0]];
        }
    } catch (e) { /* ignore */ }
}

// Cached fetch of a PYQ page (used by browsing + Load More)
async function fetchPyqsPageCached(page, limit, sort) {
    const key = 'pyqs:' + page + ':' + limit + ':' + (sort || 'newest');
    const cached = getApiSessionCache(key);
    if (cached) return cached;
    const data = await fetchPyqsPage(page, limit, sort);
    setApiSessionCache(key, data);
    return data;
}

function clearPyqsCache() {
    for (const key of Object.keys(API_SESSION_CACHE)) {
        delete API_SESSION_CACHE[key];
    }
}

// Courses loaded from local courses.json (used to populate course selects)
let coursesList = [];
let _coursesPromise = null;

// Single shared fetch of /courses.json — used both by the filter populator and
// by the homepage-section catalog builder, so the file is requested once per
// page load instead of twice (the second caller previously forced a
// cache:'no-store' re-download).
function loadCourses() {
    if (_coursesPromise) return _coursesPromise;
    _coursesPromise = fetch('/courses.json')
        .then(res => {
            if (!res.ok) throw new Error('Unable to load courses.json');
            return res.json();
        })
        .then(data => Array.isArray(data && data.courses) ? data.courses : [])
        .catch(err => {
            console.warn('courses.json not loaded:', err.message);
            return [];
        });
    return _coursesPromise;
}

// Fetch courses.json (single shared request — see loadCourses) and populate
// course filters/badge where the UI supports it.
function fetchCoursesJson() {
    loadCourses()
        .then(courses => {
            if (courses.length) {
                coursesList = courses;
                try { populateCourseFilter(); } catch (e) { /* ignore */ }
            }
        });
}

// Populate the course select used for filtering on the homepage
function populateCourseFilter() {
    const select = document.getElementById('filterCourse');
    if (!select) return;

    if (!coursesList || !coursesList.length) return;

    // Clear all options and rebuild
    select.innerHTML = '';
    
    // Add "All Courses" option first
    const allOption = document.createElement('option');
    allOption.value = '';
    allOption.textContent = 'All Courses';
    select.appendChild(allOption);

    // Add courses from courses.json
    coursesList.forEach(course => {
        const label = typeof course === 'string' ? course : (course.name || course.label || '');
        if (!label) return;
        const opt = document.createElement('option');
        opt.value = label;
        opt.textContent = label;
        select.appendChild(opt);
    });
}

// Kick off load on script initialization (ensure DOM is ready)
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', fetchCoursesJson);
} else {
    fetchCoursesJson();
}

// ===== USER AUTHENTICATION & PROFILE MANAGEMENT =====

// Global user state
let currentUser = null;
let searchGateVisible = false;

function isGoogleUser(user) {
    if (!user || !Array.isArray(user.providerData)) return false;
    return user.providerData.some(provider => provider && provider.providerId === 'google.com');
}

function requiresEmailVerification(user) {
    return !!user && !isGoogleUser(user) && !user.emailVerified;
}

async function ensureUserDocumentSynced(user) {
    if (!user) return;
    await ensureFirestore();

    const googleAccount = isGoogleUser(user);

    const userRef = db.collection('users').doc(user.uid);
    const existingDoc = await userRef.get();
    const existingData = existingDoc.exists ? existingDoc.data() : {};

    await userRef.set({
        uid: user.uid,
        email: user.email || existingData.email || '',
        name: existingData.name || existingData.signupName || user.displayName || 'User',
        signupName: existingData.signupName || existingData.name || user.displayName || 'User',
        signupEmail: existingData.signupEmail || existingData.email || user.email || '',
        signupCourse: existingData.signupCourse || existingData.course || '',
        course: existingData.course || existingData.signupCourse || '',
        phone: existingData.phone || '',
        role: existingData.role || 'user',
        emailVerified: !!user.emailVerified || googleAccount,
        createdAt: existingData.createdAt || firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
}

// ===== DPDP ACT CONSENT & ACCESSIBILITY HELPERS =====
function hasOptionalConsent(category) {
    if (category === 'essential') return true;
    try {
        if (window.DSMNRUConsent && typeof window.DSMNRUConsent.hasConsent === 'function') {
            return window.DSMNRUConsent.hasConsent(category);
        }
        const raw = window.localStorage && window.localStorage.getItem('dsmnru_consent_v1');
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        return Boolean(parsed && parsed.version === '1.0' && parsed[category] === true);
    } catch (err) {
        return false;
    }
}

function announceStatus(message) {
    try {
        let region = document.getElementById('srStatusAnnouncer');
        if (!region) {
            region = document.createElement('div');
            region.id = 'srStatusAnnouncer';
            region.className = 'visually-hidden';
            region.setAttribute('role', 'status');
            region.setAttribute('aria-live', 'polite');
            region.setAttribute('aria-atomic', 'true');
            document.body.appendChild(region);
        }
        region.textContent = '';
        setTimeout(() => { if (region) region.textContent = String(message || ''); }, 30);
    } catch (err) { /* ignore */ }
}
if (typeof window !== 'undefined') {
    window.hasOptionalConsent = hasOptionalConsent;
    window.announceStatus = announceStatus;
}

async function sendSubscriberToMakeOnce(uid, name, email, source) {
    // DPDP Act: block non-essential third-party mailing-list sync unless the
    // user has explicitly opted into the `marketing` consent category.
    if (!hasOptionalConsent('marketing')) return false;
    if (!uid || !email) return false;
    await ensureFirestore();

    const userRef = db.collection('users').doc(uid);
    const shouldSend = await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(userRef);
        const data = snapshot.exists ? snapshot.data() : {};

        if (data.makeSubscriberSynced === true || data.makeSubscriberSyncInProgress === true) {
            return false;
        }

        transaction.set(userRef, {
            makeSubscriberSyncInProgress: true,
            makeSubscriberSyncSource: source || 'unknown',
            makeSubscriberSyncRequestedAt: firebase.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        return true;
    });

    if (!shouldSend) {
        return false;
    }

    try {
        await sendSubscriberToMake(name, email);
        await userRef.set({
            makeSubscriberSynced: true,
            makeSubscriberSyncInProgress: false,
            makeSubscriberSyncedAt: firebase.firestore.FieldValue.serverTimestamp(),
            makeSubscriberSyncError: ''
        }, { merge: true });
        return true;
    } catch (error) {
        await userRef.set({
            makeSubscriberSynced: false,
            makeSubscriberSyncInProgress: false,
            makeSubscriberSyncError: error?.message || 'Webhook request failed',
            makeSubscriberSyncFailedAt: firebase.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        throw error;
    }
}

// Update UI based on auth state
function updateUploadAccessUI() {
    const uploadSection = document.querySelector('.upload-section');
    const uploadOverlay = document.getElementById('uploadFormLockOverlay');
    const uploadForm = document.getElementById('userUploadForm');
    prefillUploadEmail();
    if (!uploadSection || !uploadOverlay || !uploadForm) return;

    const formControls = uploadForm.querySelectorAll('input, button');
    uploadSection.classList.remove('upload-locked');
    uploadOverlay.style.display = 'none';
    formControls.forEach(control => {
        control.disabled = false;
    });
}

// Monitor auth state changes (registered lazily once the Auth SDK exists).
function _setupAuthStateListener() {
    if (authListenerInstalled || typeof firebase === 'undefined' || !firebase.auth) return;
    auth = firebase.auth();
    if (!auth) return;
    authListenerInstalled = true;
    auth.onAuthStateChanged(_handleAuthStateChanged);
}

async function _handleAuthStateChanged(user) {
    currentUser = user;
    updateUserUI();
    updateUploadAccessUI();
    updatePyqFilterUI();
    // handle verification block overlay
    if (!user) {
        hideVerificationBlock();
    } else if (requiresEmailVerification(user)) {
        // will be confirmed after reload
    }
    if (user) {
        // Load Firestore only for an authenticated visitor before profile sync.
        try { await ensureFirestore(); } catch (error) { console.warn('Firestore unavailable:', error.message); }
        // Check if email is verified
        user.reload()
            .then(async () => {
                await ensureUserDocumentSynced(user);
                if (requiresEmailVerification(user)) {
                    showEmailVerificationPrompt();
                } else {
                    hideVerificationBlock();
                    loadUserProfile();
                    checkAndShowProfileCompletionReminder();
                    const searchInput = document.getElementById('searchInput');
                    if (searchInput && searchInput.value.trim()) {
                        performSearch();
                    }
                }
            })
            .catch(error => {
                console.error('Error syncing auth user with Firestore profile:', error);
                if (user && requiresEmailVerification(user)) showEmailVerificationPrompt();
            });
    } else {
        hideVerificationBlock();
    }
}

// Update UI based on auth state
function updateUserUI() {
    const loggedOutMenu = document.getElementById('userLoggedOutMenu');
    const loggedInMenu = document.getElementById('userLoggedInMenu');
    const profileBtn = document.getElementById('profileBtn');
    const userDisplayName = document.getElementById('userDisplayName');

    if (currentUser) {
        loggedOutMenu.style.display = 'none';
        loggedInMenu.style.display = 'block';
        userDisplayName.textContent = currentUser.displayName || currentUser.email.split('@')[0];
        document.getElementById('userNameDisplay').textContent = currentUser.displayName || 'User';
        document.getElementById('userEmailDisplay').textContent = currentUser.email;
        
        // Show verification badge if email not verified
        const verificationBadge = document.getElementById('emailVerificationBadge');
        if (verificationBadge) {
            if (requiresEmailVerification(currentUser)) {
                verificationBadge.style.display = 'inline-block';
            } else {
                verificationBadge.style.display = 'none';
            }
        }
    } else {
        loggedOutMenu.style.display = 'block';
        loggedInMenu.style.display = 'none';
        userDisplayName.textContent = 'Login';
    }
}

// Profile dropdown toggle
function toggleProfileDropdown() {
    const profileButton = document.getElementById('profileBtn');

    const dropdown = document.getElementById('profileDropdown');
    const isOpen = dropdown.style.display === 'none';
    dropdown.style.display = isOpen ? 'block' : 'none';
    if (profileButton) profileButton.setAttribute('aria-expanded', String(isOpen));
}

// Close dropdown when clicking outside
document.addEventListener('click', function(event) {
    const profileSection = document.querySelector('.user-profile-section');
    if (profileSection && !profileSection.contains(event.target)) {
        const dropdown = document.getElementById('profileDropdown');
        if (dropdown) dropdown.style.display = 'none';
        const profileButton = document.getElementById('profileBtn');
        if (profileButton) profileButton.setAttribute('aria-expanded', 'false');
    }
});

// Close profile dropdown on Escape key and restore focus (WCAG 2.1 AA)
document.addEventListener('keydown', function(event) {
    if (event.key !== 'Escape') return;
    const dropdown = document.getElementById('profileDropdown');
    if (dropdown && dropdown.style.display !== 'none') {
        dropdown.style.display = 'none';
        const profileButton = document.getElementById('profileBtn');
        if (profileButton) {
            profileButton.setAttribute('aria-expanded', 'false');
            profileButton.focus();
        }
    }
});

// ===== LOGIN FUNCTIONS =====
async function openLoginModal() {
    await ensureFirebase();
    document.getElementById('profileDropdown').style.display = 'none';
    const modal = new bootstrap.Modal(document.getElementById('loginModal'));
    modal.show();
}

function closeLoginModal() {
    const modal = bootstrap.Modal.getInstance(document.getElementById('loginModal'));
    if (modal) modal.hide();
}

async function signInWithGoogle(providerEntryPoint) {
    if (providerEntryPoint === 'signup') {
        const consentEl = document.getElementById('signupPrivacyConsent');
        if (consentEl && !consentEl.checked) {
            const errorDiv = document.getElementById('signupError');
            if (errorDiv) {
                errorDiv.textContent = 'Please check the privacy consent box above before creating an account.';
                errorDiv.style.display = 'block';
            }
            consentEl.focus();
            return;
        }
    }
    try {
        await ensureFirebase();
        const provider = new firebase.auth.GoogleAuthProvider();
        const result = await auth.signInWithPopup(provider);
        await result.user.reload();
        await ensureUserDocumentSynced(result.user);

        // --- NEW CODE: SEND GOOGLE SIGNUPS TO MAKE.COM ---
        // Firebase tells us if this is their first time ever logging in
        const isNewUser = result.additionalUserInfo?.isNewUser || providerEntryPoint === 'signup';
        
        if (isNewUser) {
            const displayName = result.user.displayName || result.user.email.split('@')[0] || 'User';
            await sendSubscriberToMakeOnce(result.user.uid, displayName, result.user.email, 'google-signup');
        }
        // -------------------------------------------------

        const loginModal = bootstrap.Modal.getInstance(document.getElementById('loginModal'));
        if (loginModal) loginModal.hide();
        const signupModal = bootstrap.Modal.getInstance(document.getElementById('signupModal'));
        if (signupModal) signupModal.hide();

        document.getElementById('loginForm').reset();
        document.getElementById('signupForm').reset();

        showAlert({
            title: 'Signed in with Google',
            text: providerEntryPoint === 'signup' ? 'Your Google account was created and signed in.' : 'You are now signed in with your Google account.',
            icon: 'success'
        });
        // Ensure filter UI updates immediately after sign in
        try { updatePyqFilterUI(); populateCourseFilter(); } catch (e) { /* ignore */ }
    } catch (error) {
        const message = error.code === 'auth/popup-closed-by-user'
            ? 'Google sign-in was cancelled.'
            : error.message;
        const errorDiv = providerEntryPoint === 'signup'
            ? document.getElementById('signupError')
            : document.getElementById('loginError');

        if (errorDiv) {
            errorDiv.textContent = message;
            errorDiv.style.display = 'block';
        } else {
            showAlert('Error', message, 'error');
        }
    }
}

document.getElementById('loginForm').addEventListener('submit', async function(e) {
    e.preventDefault();
    await ensureFirebase();
    const email = document.getElementById('loginEmail').value;
    const password = document.getElementById('loginPassword').value;
    const errorDiv = document.getElementById('loginError');

    try {
        errorDiv.style.display = 'none';
        const result = await auth.signInWithEmailAndPassword(email, password);
        await result.user.reload();
        
        closeLoginModal();
        document.getElementById('loginForm').reset();
        
        if (!requiresEmailVerification(result.user)) {
            showAlert('Success', 'Logged in successfully!', 'success');
            try { updatePyqFilterUI(); populateCourseFilter(); } catch (e) {}
        } else {
            showAlert({
                title: 'Welcome Back!',
                html: '<p>Your email is not verified yet.</p><p>Please verify your email to unlock all features.</p>',
                icon: 'info'
            });
            showEmailVerificationPrompt();
        }
    } catch (error) {
        errorDiv.textContent = error.message;
        errorDiv.style.display = 'block';
    }
});

// Function to send new users to the beehiiv/Make.com mailing list
async function sendSubscriberToMake(name, email) {
    const webhookUrl = "https://hook.us2.make.com/sc9ldu43pg3hnq48y9d6s6fds6j48bqk";
    try {
        const response = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name, email: email })
        });

        if (!response.ok) {
            throw new Error(`Make.com webhook returned ${response.status}`);
        }

        console.log('Subscriber sent to Make.com successfully!');
    } catch (err) {
        console.error('Make.com webhook failed:', err);
        throw err;
    }
}

// ===== SIGNUP FUNCTIONS =====
async function openSignupModal() {
    await ensureFirebase();
    document.getElementById('profileDropdown').style.display = 'none';
    const modal = new bootstrap.Modal(document.getElementById('signupModal'));
    modal.show();
}

function closeSearchGateModal() {
    const modalElement = document.getElementById('searchGateModal');
    const modal = bootstrap.Modal.getInstance(modalElement) || bootstrap.Modal.getOrCreateInstance(modalElement);
    modal.hide();
    searchGateVisible = false;
}

function openSearchGateModal() {
    if (searchGateVisible) return;
    const modalElement = document.getElementById('searchGateModal');
    const modal = bootstrap.Modal.getOrCreateInstance(modalElement, {
        backdrop: 'static',
        keyboard: false
    });
    searchGateVisible = true;
    modal.show();
}

const searchGateModalElement = document.getElementById('searchGateModal');
if (searchGateModalElement) {
    searchGateModalElement.addEventListener('shown.bs.modal', function() {
        const backdrop = document.querySelector('.modal-backdrop:last-of-type');
        if (backdrop) {
            backdrop.classList.add('search-gate-backdrop');
        }
    });

    searchGateModalElement.addEventListener('hidden.bs.modal', function() {
        searchGateVisible = false;
        document.querySelectorAll('.modal-backdrop.search-gate-backdrop').forEach(backdrop => {
            backdrop.classList.remove('search-gate-backdrop');
        });
    });
}

function continueBrowsingWithoutSearch() {
    closeSearchGateModal();
    const searchInput = document.getElementById('searchInput');
    if (searchInput) {
        searchInput.value = '';
    }
    performSearch();
}

function closeSignupModal() {
    const modal = bootstrap.Modal.getInstance(document.getElementById('signupModal'));
    if (modal) modal.hide();
}

document.getElementById('signupForm').addEventListener('submit', async function(e) {
    e.preventDefault();
    await ensureFirebase();

    // 1. Lock the submit button to prevent double-clicks
    const submitBtn = e.target.querySelector('button[type="submit"]');
    const originalBtnText = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Creating...';

    const email = document.getElementById('signupEmail').value.trim();
    const password = document.getElementById('signupPassword').value;
    const confirmPassword = document.getElementById('signupConfirmPassword').value;
    const consentCheckbox = document.getElementById('signupPrivacyConsent');
    const errorDiv = document.getElementById('signupError');

    if (consentCheckbox && !consentCheckbox.checked) {
        errorDiv.textContent = 'Please confirm your consent to process your email address as described in the Privacy Policy.';
        errorDiv.style.display = 'block';
        consentCheckbox.focus();
        resetButton();
        return;
    }

    if (!email || !password || !confirmPassword) {
        errorDiv.textContent = 'Email, password, and password confirmation are required.';
        errorDiv.style.display = 'block';
        resetButton();
        return;
    }

    if (password !== confirmPassword) {
        errorDiv.textContent = 'Passwords do not match';
        errorDiv.style.display = 'block';
        resetButton();
        return;
    }

    try {
        errorDiv.style.display = 'none';
        const userCredential = await auth.createUserWithEmailAndPassword(email, password);
        const user = userCredential.user;
        const displayName = email.split('@')[0] || 'User';

        // Update user profile
        await user.updateProfile({ displayName });

        // Send verification email only for non-Google password accounts
        if (!isGoogleUser(user)) {
            await user.sendEmailVerification();
        }

        // Create user document in Firestore
        await ensureFirestore();
        await db.collection('users').doc(user.uid).set({
            uid: user.uid,
            email: email,
            signupEmail: email,
            name: displayName,
            signupName: displayName,
            course: '',
            signupCourse: '',
            emailVerified: isGoogleUser(user) ? true : false,
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            phone: '',
            preferences: {},
            role: 'user',
            privacyConsent: true,
            consentVersion: '1.0',
            consentTimestamp: new Date().toISOString()
        }, { merge: true });

        // 2. Safely call the webhook ONLY after Firestore succeeds (and only with explicit marketing consent)
        await sendSubscriberToMakeOnce(user.uid, displayName, email, 'email-signup');

        closeSignupModal();
        document.getElementById('signupForm').reset();
        
        // Show success message with verification instruction
        showAlert({
            title: 'Account Created!',
            html: isGoogleUser(user)
                ? '<p>Google account created successfully.</p><p>You can use the app immediately. No email verification is needed.</p>'
                : `<p>Account created successfully!</p><p>A verification email has been sent to <strong>${email}</strong>.</p><p>Please check your email and click the verification link to activate your account.</p><p>You can add your name and course anytime from your profile (phone number is strictly optional).</p>`,
            icon: 'success',
            confirmButtonText: 'OK'
        });
        // Update filter UI immediately for newly created users
        try { updatePyqFilterUI(); populateCourseFilter(); } catch (e) {}
    } catch (error) {
        errorDiv.textContent = error.message;
        errorDiv.style.display = 'block';
    } finally {
        // Always unlock the button when finished
        resetButton();
    }

    function resetButton() {
        submitBtn.disabled = false;
        submitBtn.innerHTML = originalBtnText;
    }
});

// ===== PROFILE FUNCTIONS =====
async function openProfileModal() {
    await ensureFirebase();
    document.getElementById('profileDropdown').style.display = 'none';
    if (currentUser) {
        loadUserProfile();
        const modal = new bootstrap.Modal(document.getElementById('profileModal'));
        modal.show();
    }
}

async function loadUserProfile() {
    if (!currentUser) return;
    await ensureFirestore();
    
    try {
        await ensureUserDocumentSynced(currentUser);
        const userDoc = await db.collection('users').doc(currentUser.uid).get();
        if (userDoc.exists) {
            const userData = userDoc.data();
            const nameValue = userData.name || userData.signupName || currentUser.displayName || '';
            const emailValue = userData.email || userData.signupEmail || currentUser.email || '';
            const courseValue = userData.course || userData.signupCourse || '';
            const phoneValue = userData.phone || '';

            document.getElementById('profileName').value = nameValue;
            document.getElementById('profileEmail').value = emailValue;
            document.getElementById('profileCourse').value = courseValue;
            document.getElementById('profilePhone').value = phoneValue;

            document.getElementById('profileEmail').readOnly = true;
            
            if (userData.createdAt) {
                const date = new Date(userData.createdAt.toDate()).toLocaleDateString();
                document.getElementById('profileCreatedDate').textContent = date;
            }
        } else {
            document.getElementById('profileName').value = currentUser.displayName || 'User';
            document.getElementById('profileEmail').value = currentUser.email || '';
            document.getElementById('profileCourse').value = '';
            document.getElementById('profilePhone').value = '';
        }
    } catch (error) {
        console.error('Error loading profile:', error);
    }

    // Points are independent of the profile document — a contribution can be
    // rewarded before an account exists, so they live in `reward_accounts`.
    loadProfileRewards();
}

// ===== PYQ CONTRIBUTION POINTS (read-only for students) =====
function rewardTimestampValue(value) {
    if (!value) return 0;
    if (typeof value.toDate === 'function') {
        const date = value.toDate();
        return Number.isFinite(date.getTime()) ? date.getTime() : 0;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function rewardTypeLabel(type) {
    if (window.DSMNRUPoints && type === window.DSMNRUPoints.PYQ_UPLOAD_REWARD_TYPE) return 'PYQ Contribution';
    return String(type || 'Reward');
}

async function loadProfileRewards() {
    // Only index.html renders the points card — skip the reads elsewhere.
    if (!document.getElementById('profilePointsCard')) return;
    const valueEl = document.getElementById('profilePointsValue');
    const historyEl = document.getElementById('profilePointsHistory');
    const helpers = window.DSMNRUPoints;

    if (!helpers || !currentUser || !currentUser.email) {
        if (valueEl) valueEl.textContent = '0';
        if (historyEl) {
            historyEl.innerHTML = '<div class="pyq-points-empty">Sign in with the email you used to contribute to see your points.</div>';
        }
        return;
    }

    const email = helpers.normalizeRewardEmail(currentUser.email);
    const accountKey = helpers.rewardAccountKey(email);
    if (valueEl) valueEl.textContent = '…';
    if (historyEl) historyEl.innerHTML = '<div class="pyq-points-empty">Loading…</div>';

    try {
        await ensureFirestore();

        const accountRef = db.collection('reward_accounts').doc(accountKey);
        const accountSnap = await accountRef.get();
        let points = 0;

        if (accountSnap.exists) {
            const account = accountSnap.data() || {};
            points = Number(account.points) || 0;
            // Points earned before this email had an account are linked to the
            // signed-in user on first visit. Rules only allow the `uid` field
            // to change here — the balance can never be touched by a client.
            if (account.uid !== currentUser.uid) {
                await accountRef.update({ uid: currentUser.uid }).catch(err => {
                    console.warn('Could not link reward account to this user:', err.message);
                });
            }
        }

        if (valueEl) valueEl.textContent = String(points);

        // Equality-only query → no composite index required. Sorted client-side.
        const txSnap = await db.collection('point_transactions')
            .where('email', '==', email)
            .limit(20)
            .get();

        const entries = txSnap.docs
            .map(doc => ({ id: doc.id, ...doc.data() }))
            .sort((a, b) => rewardTimestampValue(b.createdAt) - rewardTimestampValue(a.createdAt));

        if (!entries.length) {
            if (historyEl) {
                historyEl.innerHTML = '<div class="pyq-points-empty">No contributions yet — upload a PYQ to earn 10 points.</div>';
            }
            return;
        }

        if (historyEl) {
            historyEl.innerHTML = entries.map(entry => {
                const amount = Number(entry.amount) || 0;
                const ts = rewardTimestampValue(entry.createdAt);
                const dateLabel = ts ? new Date(ts).toLocaleDateString() : '';
                return ''
                    + '<div class="pyq-points-entry">'
                    + `<span class="pyq-points-entry-amount">+${escapeUploadText(amount)}</span>`
                    + `<span class="pyq-points-entry-label">${escapeUploadText(rewardTypeLabel(entry.type))}</span>`
                    + `<span class="pyq-points-entry-date">${escapeUploadText(dateLabel)}</span>`
                    + '</div>';
            }).join('');
        }
    } catch (error) {
        console.error('Error loading PYQ points:', error);
        if (valueEl) valueEl.textContent = '—';
        if (historyEl) {
            historyEl.innerHTML = '<div class="pyq-points-empty">Could not load your points right now.</div>';
        }
    }
}

    document.getElementById('profileForm').addEventListener('submit', async function(e) {
    e.preventDefault();
    if (!currentUser) return;
    await ensureFirebase();

    const name = document.getElementById('profileName').value.trim();
    const course = document.getElementById('profileCourse').value.trim();
    const phone = document.getElementById('profilePhone').value.trim();
    const errorDiv = document.getElementById('profileError');
    const successDiv = document.getElementById('profileSuccess');

    // Data minimization (DPDP Act): Phone number is strictly optional.
    if (!name) {
        errorDiv.textContent = 'Full name is required.';
        errorDiv.style.display = 'block';
        return;
    }

    try {
        errorDiv.style.display = 'none';
        successDiv.style.display = 'none';

        // Update auth profile
        await currentUser.updateProfile({
            displayName: name
        });

        // Update Firestore user document
        await db.collection('users').doc(currentUser.uid).set({
            name: name,
            course: course,
            phone: phone,
            email: currentUser.email,
            uid: currentUser.uid
        }, { merge: true });

        successDiv.textContent = 'Profile updated successfully!';
        successDiv.style.display = 'block';
        updateUserUI();
        
        // Clear dismissal timestamp so reminder won't show again for this profile
        localStorage.removeItem('profileCompletionDismissed');
        
        // Close the profile completion reminder modal if it's open
        const profileCompletionModal = bootstrap.Modal.getInstance(document.getElementById('profileCompletionModal'));
        if (profileCompletionModal) {
            profileCompletionModal.hide();
        }
        
        setTimeout(() => {
            successDiv.style.display = 'none';
        }, 3000);
    } catch (error) {
        errorDiv.textContent = error.message;
        errorDiv.style.display = 'block';
    }
});

// ===== SETTINGS FUNCTIONS =====
async function openSettingsModal() {
    await ensureFirebase();
    document.getElementById('profileDropdown').style.display = 'none';
    const modal = new bootstrap.Modal(document.getElementById('settingsModal'));
    modal.show();
}

function openChangePasswordModal() {
    const settingsModal = bootstrap.Modal.getInstance(document.getElementById('settingsModal'));
    if (settingsModal) settingsModal.hide();
    
    const modal = new bootstrap.Modal(document.getElementById('changePasswordModal'));
    modal.show();
}

    document.getElementById('changePasswordForm').addEventListener('submit', async function(e) {
    e.preventDefault();
    if (!currentUser) return;
    await ensureFirebase();

    const currentPassword = document.getElementById('currentPassword').value;
    const newPassword = document.getElementById('newPassword').value;
    const confirmPassword = document.getElementById('confirmNewPassword').value;
    const errorDiv = document.getElementById('passwordError');
    const successDiv = document.getElementById('passwordSuccess');

    if (newPassword !== confirmPassword) {
        errorDiv.textContent = 'New passwords do not match';
        errorDiv.style.display = 'block';
        return;
    }

    try {
        errorDiv.style.display = 'none';
        successDiv.style.display = 'none';

        // Re-authenticate user
        const credential = firebase.auth.EmailAuthProvider.credential(
            currentUser.email,
            currentPassword
        );
        await currentUser.reauthenticateWithCredential(credential);

        // Update password
        await currentUser.updatePassword(newPassword);

        successDiv.textContent = 'Password updated successfully!';
        successDiv.style.display = 'block';
        document.getElementById('changePasswordForm').reset();

        setTimeout(() => {
            const modal = bootstrap.Modal.getInstance(document.getElementById('changePasswordModal'));
            if (modal) modal.hide();
        }, 2000);
    } catch (error) {
        errorDiv.textContent = error.message;
        errorDiv.style.display = 'block';
    }
});

async function exportMyUserData() {
    await ensureFirebase();
    const user = auth && auth.currentUser ? auth.currentUser : currentUser;
    if (!user) {
        showAlert('Login Required', 'Please sign in to export your personal data.', 'info');
        return;
    }

    announceStatus('Preparing your personal data export...');
    let exportPayload = null;

    try {
        const idToken = typeof user.getIdToken === 'function' ? await user.getIdToken(true) : '';
        if (idToken) {
            const response = await fetch(buildApiUrl('/user/export'), {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${idToken}`,
                    'Accept': 'application/json'
                }
            });
            if (response.ok) {
                exportPayload = await response.json();
            } else {
                console.warn('Worker /api/user/export returned HTTP ' + response.status + '; attempting local fallback.');
            }
        }
    } catch (err) {
        console.warn('Worker /api/user/export unavailable; attempting local fallback:', err && err.message);
    }

    // Fallback: assemble readable client-side records if Worker endpoint is unreachable.
    if (!exportPayload) {
        try {
            await ensureFirestore();
            const userSnap = await db.collection('users').doc(user.uid).get();
            const profileData = userSnap && userSnap.exists ? userSnap.data() : null;
            let rewardAccount = null;
            let pointTransactions = [];
            if (window.DSMNRUPoints && user.email) {
                const emailNorm = window.DSMNRUPoints.normalizeRewardEmail(user.email);
                const accountKey = window.DSMNRUPoints.rewardAccountKey(emailNorm);
                try {
                    const raSnap = await db.collection('reward_accounts').doc(accountKey).get();
                    if (raSnap && raSnap.exists) rewardAccount = raSnap.data();
                } catch (_) { /* ignore */ }
                try {
                    const txSnap = await db.collection('point_transactions').where('email', '==', emailNorm).get();
                    pointTransactions = (txSnap && txSnap.docs) ? txSnap.docs.map(d => ({ id: d.id, ...d.data() })) : [];
                } catch (_) { /* ignore */ }
            }
            exportPayload = {
                schemaVersion: '1.0',
                exportedAt: new Date().toISOString(),
                source: 'client-fallback',
                legalBasis: 'Digital Personal Data Protection Act, 2023 (Section 11 — Right to Access Personal Data)',
                account: {
                    uid: user.uid,
                    email: user.email || null,
                    displayName: user.displayName || null,
                    emailVerified: Boolean(user.emailVerified)
                },
                profile: profileData,
                contributorRewards: {
                    account: rewardAccount,
                    transactions: pointTransactions
                }
            };
        } catch (fallbackErr) {
            showAlert('Export Failed', 'Unable to export your data right now. Please try again or email contact@dsmnrupyq.lovie.me.', 'error');
            return;
        }
    }

    // Append browser-local consent preference snapshot for complete transparency.
    try {
        const consentRaw = localStorage.getItem('dsmnru_consent_v1');
        exportPayload.localBrowserConsent = consentRaw ? JSON.parse(consentRaw) : null;
    } catch (_) { /* ignore */ }

    const jsonString = JSON.stringify(exportPayload, null, 2);
    const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dsmnru-pyq-my-data-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);

    announceStatus('Your personal data JSON export has been downloaded.');
    showAlert('Data Export Ready', 'Your personal data has been downloaded as a JSON file.', 'success');
}

function deleteAccountConfirm() {
    showAlert({
        title: 'Delete Account & Erase Data?',
        text: 'This permanently deletes your profile, points balance/history, comments, requests, and Firebase login under the DPDP Act. Historical approved submissions are anonymized. This cannot be undone.',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#d33',
        cancelButtonColor: '#334155',
        confirmButtonText: 'Yes, erase my account & data'
    }).then(async (result) => {
        if (!result.isConfirmed) return;
        try {
            await ensureFirebase();
            await ensureFirestore();
            const user = auth.currentUser;
            if (!user) {
                showAlert('Not Signed In', 'Please sign in again to delete your account.', 'info');
                return;
            }

            announceStatus('Deleting your account and erasing personal data...');
            let serverDeletedAuth = false;
            try {
                const idToken = typeof user.getIdToken === 'function' ? await user.getIdToken(true) : '';
                if (idToken) {
                    const res = await fetch(buildApiUrl('/user/delete'), {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${idToken}`,
                            'Content-Type': 'application/json'
                        }
                    });
                    if (res.ok) {
                        const data = await res.json().catch(() => ({}));
                        serverDeletedAuth = Boolean(data && data.deleted && data.deleted.authAccountDeleted);
                    }
                }
            } catch (workerErr) {
                console.warn('Worker /api/user/delete fallback to client deletion:', workerErr && workerErr.message);
            }

            // Ensure Firestore user profile doc is deleted client-side if still present.
            try {
                await db.collection('users').doc(user.uid).delete();
            } catch (_) { /* may already be deleted by Worker */ }

            // Ensure Firebase Auth account is deleted client-side if Worker couldn't remove it.
            if (!serverDeletedAuth) {
                try {
                    await user.delete();
                } catch (authErr) {
                    if (authErr && (authErr.code === 'auth/user-not-found' || authErr.code === 'auth/user-token-expired')) {
                        // Already deleted on the server.
                    } else if (authErr && authErr.code === 'auth/requires-recent-login') {
                        throw new Error('For security, please log out, log back in, and click Delete Account again (or email contact@dsmnrupyq.lovie.me for erasure).');
                    } else {
                        throw authErr;
                    }
                }
            } else {
                try { await auth.signOut(); } catch (_) { /* ignore */ }
            }

            try { localStorage.removeItem('profileCompletionDismissed'); } catch (_) { /* ignore */ }
            ['profileModal', 'settingsModal'].forEach(id => {
                const el = document.getElementById(id);
                const inst = el && window.bootstrap && bootstrap.Modal.getInstance(el);
                if (inst) inst.hide();
            });

            announceStatus('Your account and personal data have been permanently deleted.');
            showAlert('Account Deleted', 'Your account and associated personal data have been erased.', 'success');
        } catch (error) {
            showAlert('Deletion Error', (error && error.message) || 'Could not complete deletion. Contact contact@dsmnrupyq.lovie.me.', 'error');
        }
    });
}
if (typeof window !== 'undefined') {
    window.exportMyUserData = exportMyUserData;
    window.deleteAccountConfirm = deleteAccountConfirm;
}

// ===== EMAIL VERIFICATION FUNCTIONS =====
let _verificationBlockEl = null;
function ensureVerificationBlock() {
    if (_verificationBlockEl) return _verificationBlockEl;
    _verificationBlockEl = document.createElement('div');
    _verificationBlockEl.id = 'verificationBlockOverlay';
    _verificationBlockEl.style.cssText = 'position:fixed;inset:0;background:rgba(2,6,23,0.97);z-index:1085;display:none;align-items:center;justify-content:center;padding:1rem;';
    _verificationBlockEl.innerHTML = `<div style="max-width:460px;width:100%;background:linear-gradient(180deg, rgba(15,23,42,0.96), rgba(15,23,42,0.88));border:1px solid rgba(110,231,216,0.22);border-radius:22px;padding:1.5rem 1.25rem;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.5);">
        <div style="width:64px;height:64px;margin:0 auto 12px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#f59e0b,#f97316);color:#fff;font-size:1.6rem;"><i class="fas fa-envelope"></i></div>
        <h5 style="color:#f8fafc;font-weight:800;margin:0 0 8px;">Verify your email to continue</h5>
        <p style="color:rgba(203,213,225,0.78);font-size:13px;line-height:1.5;margin:0 0 14px;">We sent a link to <strong id="verificationBlockEmail" style="color:#f8fafc;"></strong>. You must verify before you can search, view papers or comment. Check spam too.</p>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <button class="btn btn-primary btn-sm" onclick="resendVerificationEmail()"><i class="fas fa-redo me-1"></i> Resend email</button>
            <button class="btn btn-outline-light btn-sm" onclick="checkEmailVerification()"><i class="fas fa-check me-1"></i> I verified — Check</button>
            <button class="btn btn-outline-danger btn-sm" onclick="logoutAndChangeEmail()"><i class="fas fa-sign-out-alt me-1"></i> Use different email</button>
        </div>
        <small style="color:rgba(203,213,225,0.55);display:block;margin-top:10px;">No email? Click “Use different email” to delete this unverified account and sign up again.</small>
    </div>`;
    document.body.appendChild(_verificationBlockEl);
    return _verificationBlockEl;
}
function showEmailVerificationPrompt() {
    if (!currentUser) return;
    const modalElement = document.getElementById('emailVerificationModal');
    const blockEl = ensureVerificationBlock();
    const emailEl = document.getElementById('verificationEmail');
    const blockEmailEl = document.getElementById('verificationBlockEmail');
    if (emailEl) emailEl.textContent = currentUser.email;
    if (blockEmailEl) blockEmailEl.textContent = currentUser.email;
    // Show blocking overlay (covers entire page, cannot be bypassed by closing modal)
    if (blockEl) blockEl.style.display = 'flex';
    // Also show the Bootstrap modal as static (cannot be dismissed)
    if (modalElement) {
        const modal = bootstrap.Modal.getOrCreateInstance(modalElement, {backdrop: 'static', keyboard: false});
        modal.show();
        // If user somehow hides the modal (console), re-show while still unverified
        modalElement.addEventListener('hidden.bs.modal', function handler() {
            if (currentUser && requiresEmailVerification(currentUser)) {
                setTimeout(() => {
                    const m = bootstrap.Modal.getOrCreateInstance(modalElement, {backdrop: 'static', keyboard: false});
                    m.show();
                }, 200);
            } else {
                modalElement.removeEventListener('hidden.bs.modal', handler);
                if (blockEl) blockEl.style.display = 'none';
            }
        });
    }
}
function hideVerificationBlock() {
    ['verificationBlockOverlay','paperVerificationBlock'].forEach(id=>{
        const el=document.getElementById(id);
        if(el) el.style.display='none';
    });
    const modalElement = document.getElementById('emailVerificationModal');
    if (modalElement) {
        try { bootstrap.Modal.getInstance(modalElement)?.hide(); } catch(e){}
    }
}
function isVerifiedOrPrompt() {
    if (currentUser && requiresEmailVerification(currentUser)) {
        showEmailVerificationPrompt();
        return false;
    }
    return true;
}

async function logoutAndChangeEmail() {
    showAlert({
        title: 'Use Different Email?',
        html: '<p>This will log you out so you can create a new account with a different email address.</p><p><strong>Note:</strong> Your current unverified account will be deleted.</p>',
        icon: 'question',
        showCancelButton: true,
        confirmButtonColor: '#d33',
        confirmButtonText: 'Yes, logout and change email',
        cancelButtonText: 'Cancel'
    }).then(async (result) => {
        if (result.isConfirmed) {
            try {
                await ensureFirebase();
                await ensureFirestore();
                const user = auth.currentUser;
                const uid = user.uid;

                // Close verification modal
                const modal = bootstrap.Modal.getInstance(document.getElementById('emailVerificationModal'));
                if (modal) modal.hide();

                // Delete user data from Firestore
                await db.collection('users').doc(uid).delete();
                
                // Delete Firebase Auth user
                await user.delete();
                
                // Sign out
                await auth.signOut();
                
                showAlert({
                    title: 'Account Deleted',
                    text: 'Your account has been deleted. You can now sign up with a different email.',
                    icon: 'success'
                }).then(() => {
                    // Show signup modal
                    openSignupModal();
                });
            } catch (error) {
                if (error.code === 'auth/requires-recent-login') {
                    showAlert({
                        title: 'Re-authentication Required',
                        text: 'Please log out and log back in to delete your account. Then try again.',
                        icon: 'warning'
                    }).then(async () => {
                        await auth.signOut();
                        window.location.reload();
                    });
                } else {
                    showAlert('Error', error.message, 'error');
                }
            }
        }
    });
}

async function resendVerificationEmail() {
    try {
        await ensureFirebase();
        const resendBtn = document.getElementById('resendVerificationBtn');
        const originalText = resendBtn.innerHTML;
        resendBtn.disabled = true;
        
        await currentUser.sendEmailVerification();
        
        showAlert({
            title: 'Email Sent!',
            text: 'Verification email has been sent to ' + currentUser.email,
            icon: 'success',
            timer: 3000
        });
        
        resendBtn.disabled = false;
        resendBtn.innerHTML = originalText;
    } catch (error) {
        showAlert('Error', error.message, 'error');
        resendBtn.disabled = false;
    }
}

async function checkEmailVerification() {
    try {
        await ensureFirebase();
        await currentUser.reload();

        if (currentUser.emailVerified) {
            // Update Firestore document
            await ensureFirestore();
            await db.collection('users').doc(currentUser.uid).set({
                emailVerified: true
            }, { merge: true });
            
            hideVerificationBlock();
            const modal = bootstrap.Modal.getInstance(document.getElementById('emailVerificationModal'));
            if (modal) modal.hide();
            
            showAlert({
                title: 'Email Verified!',
                text: 'Your email has been verified successfully. You now have full access to all features.',
                icon: 'success'
            });
            
            updateUploadAccessUI();
            // also reload profile and allow actions
            try { await ensureUserDocumentSynced(currentUser); loadUserProfile(); } catch(e){}
        } else {
            showAlert({
                title: 'Email Not Verified Yet',
                text: 'Please check your email and click the verification link. Then try again.',
                icon: 'info'
            });
        }
    } catch (error) {
        showAlert('Error', error.message, 'error');
    }
}

// ===== PROFILE COMPLETION REMINDER FUNCTIONS =====
function isProfileComplete(userData) {
    if (!userData) return false;
    
    // Data minimization (DPDP Act): only Name and Course are considered for
    // profile completeness — Phone Number is strictly optional.
    const hasName = userData.name && userData.name.trim() && userData.name !== 'User';
    const hasCourse = userData.course && userData.course.trim();
    
    return Boolean(hasName && hasCourse);
}

async function checkAndShowProfileCompletionReminder() {
    if (!currentUser) return;
    
    try {
        // Fetch user document to check profile completeness
        const userDoc = await db.collection('users').doc(currentUser.uid).get();
        const userData = userDoc.exists ? userDoc.data() : {};
        
        // Check if profile is incomplete
        if (!isProfileComplete(userData)) {
            // Check if user has dismissed the reminder recently (within 24 hours)
            const lastDismissed = localStorage.getItem('profileCompletionDismissed');
            if (lastDismissed) {
                const hoursSinceDismissed = (Date.now() - parseInt(lastDismissed)) / (1000 * 60 * 60);
                if (hoursSinceDismissed < 24) {
                    // User dismissed recently, don't show again
                    return;
                }
            }
            
            // Show the reminder modal
            showProfileCompletionReminder();
        }
    } catch (error) {
        console.error('Error checking profile completion:', error);
    }
}

function showProfileCompletionReminder() {
    const modalElement = document.getElementById('profileCompletionModal');
    if (modalElement) {
        const modal = new bootstrap.Modal(modalElement, {
            backdrop: 'static',
            keyboard: false
        });
        modal.show();
    }
}

function dismissProfileCompletionReminder() {
    const modal = bootstrap.Modal.getInstance(document.getElementById('profileCompletionModal'));
    if (modal) modal.hide();
    
    // Store timestamp of dismissal in localStorage
    localStorage.setItem('profileCompletionDismissed', Date.now().toString());
}

function openProfileModalFromReminder() {
    const modal = bootstrap.Modal.getInstance(document.getElementById('profileCompletionModal'));
    if (modal) modal.hide();
    
    // Clear the dismissal timestamp so reminder can show again after completion
    localStorage.removeItem('profileCompletionDismissed');
    
    // Open profile modal
    openProfileModal();
}

// ===== LOGOUT FUNCTION =====
function logout() {
    showAlert({
        title: 'Logout?',
        text: 'You will be logged out from your account.',
        icon: 'question',
        showCancelButton: true,
        confirmButtonText: 'Yes, logout'
    }).then(async (result) => {
        if (result.isConfirmed) {
            try {
                await ensureFirebase();
                await auth.signOut();
                document.getElementById('profileDropdown').style.display = 'none';
                showAlert('Logged Out', 'You have been logged out successfully.', 'success');
            } catch (error) {
                showAlert('Error', error.message, 'error');
            }
        }
    });
}

// User Upload Handler — strict MIME allowlist matching Cloudflare Worker
const ALLOWED_UPLOAD_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function isImageFile(file) {
    if (!file || typeof file.type !== 'string') return false;
    const mime = file.type.split(';')[0].trim().toLowerCase();
    return ALLOWED_UPLOAD_IMAGE_MIMES.has(mime);
}

function isPdfFile(file) {
    if (!file) return false;
    const mime = typeof file.type === 'string' ? file.type.split(';')[0].trim().toLowerCase() : '';
    if (mime === 'application/pdf') return true;
    return mime === '' && /\.pdf$/i.test(file.name || '');
}

function formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }

    const units = ['B', 'KB', 'MB', 'GB'];
    let size = bytes;
    let unitIndex = 0;

    while (size >= 1024 && unitIndex < units.length - 1) {
        size /= 1024;
        unitIndex += 1;
    }

    const precision = unitIndex === 0 ? 0 : 1;
    return `${size.toFixed(precision)} ${units[unitIndex]}`;
}

function renderSelectedUploadFilesPreview(files) {
    const previewContainer = document.getElementById('uploadFilePreview');
    const previewSummary = document.getElementById('uploadFilePreviewSummary');
    const previewPages = document.getElementById('uploadFilePreviewPages');
    const previewList = document.getElementById('uploadFilePreviewList');

    if (!previewContainer || !previewSummary || !previewPages || !previewList) {
        return;
    }

    const selectedFiles = Array.from(files || []);
    previewList.innerHTML = '';
    previewContainer.classList.remove('is-warning');

    if (!selectedFiles.length) {
        previewContainer.style.display = 'none';
        previewSummary.textContent = 'No files selected';
        previewPages.textContent = 'Estimated pages: 0';
        return;
    }

    const imageFiles = selectedFiles.filter(isImageFile);
    const pdfFiles = selectedFiles.filter(isPdfFile);
    const unsupportedFiles = selectedFiles.filter(file => !isImageFile(file) && !isPdfFile(file));
    const totalSize = selectedFiles.reduce((sum, file) => sum + (file.size || 0), 0);

    let summaryText = `${selectedFiles.length} file(s) selected (${formatFileSize(totalSize)})`;
    let pagesText = 'Estimated pages: 0';

    if (imageFiles.length && !pdfFiles.length) {
        pagesText = `Estimated pages after conversion: ~${imageFiles.length}`;
    } else if (pdfFiles.length === 1 && !imageFiles.length) {
        const pdfSize = pdfFiles[0].size || 0;
        summaryText = `1 PDF selected (${formatFileSize(pdfSize)})`;
        pagesText = 'Estimated pages: using existing PDF';
    } else if (pdfFiles.length && imageFiles.length) {
        previewContainer.classList.add('is-warning');
        pagesText = `Estimated pages: ~${imageFiles.length} (images only)`;
        summaryText = 'Mixed selection detected (PDF + images). Please choose one mode.';
    } else if (unsupportedFiles.length) {
        previewContainer.classList.add('is-warning');
        pagesText = 'Estimated pages: unsupported file type selected';
    }

    if (unsupportedFiles.length) {
        previewContainer.classList.add('is-warning');
    }

    previewSummary.textContent = summaryText;
    previewPages.textContent = pagesText;
    previewContainer.style.display = 'block';

    selectedFiles.forEach(file => {
        const item = document.createElement('li');
        const name = document.createElement('span');
        const size = document.createElement('span');
        const typeLabel = document.createElement('span');

        name.className = 'file-name';
        size.className = 'file-size';
        typeLabel.className = 'file-size';
        name.textContent = file.name || 'Unnamed file';
        size.textContent = formatFileSize(file.size || 0);
        typeLabel.textContent = isPdfFile(file) ? 'PDF' : (isImageFile(file) ? 'Image' : 'File');
        typeLabel.title = typeLabel.textContent;

        item.title = file.name || 'Unnamed file';

        item.appendChild(name);
        item.appendChild(typeLabel);
        item.appendChild(size);
        previewList.appendChild(item);
    });
}

function loadImageElementFromFile(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = function() {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => reject(new Error(`Failed to read image: ${file.name}`));
            image.src = reader.result;
        };
        reader.onerror = () => reject(new Error(`Failed to load file: ${file.name}`));
        reader.readAsDataURL(file);
    });
}

let jsPdfLoaderPromise = null;

function loadJsPdfLibrary() {
    if (window.jspdf && window.jspdf.jsPDF) {
        return Promise.resolve(window.jspdf);
    }

    if (jsPdfLoaderPromise) {
        return jsPdfLoaderPromise;
    }

    jsPdfLoaderPromise = new Promise((resolve, reject) => {
        const existingScript = document.querySelector('script[data-jspdf-loader="true"]');
        if (existingScript) {
            existingScript.addEventListener('load', () => resolve(window.jspdf));
            existingScript.addEventListener('error', () => reject(new Error('Failed to load PDF converter.')));
            return;
        }

        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js';
        script.async = true;
        script.dataset.jspdfLoader = 'true';
        script.onload = () => resolve(window.jspdf);
        script.onerror = () => reject(new Error('Failed to load PDF converter.'));
        document.head.appendChild(script);
    }).catch(error => {
        jsPdfLoaderPromise = null;
        throw error;
    });

    return jsPdfLoaderPromise;
}

async function convertImagesToPdfUnderLimit(imageFiles, maxBytes, setStatus) {
    const jspdfNamespace = await loadJsPdfLibrary();

    const images = await Promise.all(imageFiles.map(file => loadImageElementFromFile(file)));
    const { jsPDF } = jspdfNamespace;
    const attempts = [
        { maxDimension: 2000, quality: 0.9 },
        { maxDimension: 1700, quality: 0.82 },
        { maxDimension: 1500, quality: 0.76 },
        { maxDimension: 1300, quality: 0.7 },
        { maxDimension: 1100, quality: 0.64 },
        { maxDimension: 900, quality: 0.58 }
    ];

    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
        const attempt = attempts[attemptIndex];
        setStatus(`Converting images to PDF (attempt ${attemptIndex + 1}/${attempts.length})...`);

        const pdf = new jsPDF({ orientation: 'p', unit: 'pt', format: 'a4', compress: true });
        const pageWidth = pdf.internal.pageSize.getWidth();
        const pageHeight = pdf.internal.pageSize.getHeight();
        const margin = 20;
        const contentWidth = pageWidth - margin * 2;
        const contentHeight = pageHeight - margin * 2;

        for (let imageIndex = 0; imageIndex < images.length; imageIndex += 1) {
            const image = images[imageIndex];

            const sourceWidth = image.naturalWidth || image.width;
            const sourceHeight = image.naturalHeight || image.height;
            const sourceScale = Math.min(1, attempt.maxDimension / Math.max(sourceWidth, sourceHeight));
            const canvasWidth = Math.max(1, Math.round(sourceWidth * sourceScale));
            const canvasHeight = Math.max(1, Math.round(sourceHeight * sourceScale));

            const canvas = document.createElement('canvas');
            canvas.width = canvasWidth;
            canvas.height = canvasHeight;
            const ctx = canvas.getContext('2d', { alpha: false });
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvasWidth, canvasHeight);
            ctx.drawImage(image, 0, 0, canvasWidth, canvasHeight);

            const imageDataUrl = canvas.toDataURL('image/jpeg', attempt.quality);
            const fitScale = Math.min(contentWidth / canvasWidth, contentHeight / canvasHeight);
            const renderWidth = canvasWidth * fitScale;
            const renderHeight = canvasHeight * fitScale;
            const x = (pageWidth - renderWidth) / 2;
            const y = (pageHeight - renderHeight) / 2;

            if (imageIndex > 0) {
                pdf.addPage();
            }
            pdf.addImage(imageDataUrl, 'JPEG', x, y, renderWidth, renderHeight, undefined, 'FAST');
        }

        const pdfBlob = pdf.output('blob');
        if (pdfBlob.size <= maxBytes) {
            return new File([pdfBlob], `images-${Date.now()}.pdf`, { type: 'application/pdf' });
        }
    }

    throw new Error('Could not generate a PDF under 10MB. Please upload fewer or clearer-compressed images.');
}

// ── PYQ contribution points (shared with admin.js via points.js) ──────────
// points.js is the single source of truth for email normalization, the reward
// account key and the reward amount. Nothing on the public pages may write a
// points balance — only the admin panel can award points (admin.js), and the
// Firestore rules reject any other write.

function getPointsHelpers() {
    if (window.DSMNRUPoints) return window.DSMNRUPoints;
    throw new Error('Contribution points module is still loading — please refresh and try again.');
}

function escapeUploadText(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * Best-effort "submission received" email via the Cloudflare Worker (Resend).
 *
 * Called AFTER the pendingUploads document was created successfully. The
 * request is fire-and-forget with its own timeout: email is secondary to the
 * actual submission, so this function swallows every error (endpoint down,
 * 4xx/5xx, offline) and never throws, never blocks, and never changes the
 * upload result. All content is re-validated and HTML-escaped server-side.
 */
function notifySubmissionReceived(data) {
    try {
        if (typeof fetch !== 'function') return;
        const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        const timeoutId = controller
            ? setTimeout(function () { controller.abort(); }, 8000)
            : null;
        const settle = function () {
            if (timeoutId) clearTimeout(timeoutId);
        };
        fetch(buildApiUrl('/email/submission-received'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                submissionId: data.submissionId || '',
                to: data.to || '',
                title: data.title || '',
                course: data.course || '',
                semester: data.semester || '',
                studentName: data.studentName || ''
            }),
            signal: controller ? controller.signal : undefined
        }).then(function (response) {
            settle();
            if (!response.ok) {
                console.warn('Submission receipt email was not sent (HTTP ' + response.status + '). The submission itself is unaffected.');
            }
        }).catch(function (error) {
            settle();
            console.warn('Submission receipt email skipped: ' + ((error && error.message) ? error.message : error));
        });
    } catch (error) {
        console.warn('Submission receipt email skipped: ' + ((error && error.message) ? error.message : error));
    }
}

// Minimal abuse protection for the public (no sign-in) upload form. It only
// guards the browser; the real guardrails are the Firestore rules, which
// reject anything that is not a valid pending submission.
const UPLOAD_THROTTLE_KEY = 'dsmnruUploadThrottle';
const UPLOAD_THROTTLE_MIN_GAP_MS = 45 * 1000;
const UPLOAD_THROTTLE_WINDOW_MS = 6 * 60 * 60 * 1000;
const UPLOAD_THROTTLE_MAX_PER_WINDOW = 5;

function readUploadThrottleLog() {
    try {
        const raw = window.localStorage.getItem(UPLOAD_THROTTLE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(entry => Number.isFinite(entry) && Date.now() - entry < UPLOAD_THROTTLE_WINDOW_MS);
    } catch (error) {
        return [];
    }
}

function getUploadThrottleState() {
    const log = readUploadThrottleLog();
    if (log.length >= UPLOAD_THROTTLE_MAX_PER_WINDOW) {
        const waitMinutes = Math.max(1, Math.ceil((UPLOAD_THROTTLE_WINDOW_MS - (Date.now() - log[0])) / 60000));
        return {
            allowed: false,
            message: `You have already submitted ${log.length} PYQs. Please try again in about ${waitMinutes} minute(s).`
        };
    }
    const last = log.length ? log[log.length - 1] : 0;
    if (last && Date.now() - last < UPLOAD_THROTTLE_MIN_GAP_MS) {
        const waitSeconds = Math.ceil((UPLOAD_THROTTLE_MIN_GAP_MS - (Date.now() - last)) / 1000);
        return {
            allowed: false,
            message: `Please wait ${waitSeconds} second(s) before submitting another PYQ.`
        };
    }
    return { allowed: true, message: '' };
}

function recordUploadThrottle() {
    try {
        const log = readUploadThrottleLog();
        log.push(Date.now());
        window.localStorage.setItem(UPLOAD_THROTTLE_KEY, JSON.stringify(log.slice(-UPLOAD_THROTTLE_MAX_PER_WINDOW)));
    } catch (error) {
        // Storage blocked (private mode) — uploads still work, just unthrottled.
    }
}

// Keep the email field pre-filled for signed-in students so a contribution
// always lands on the reward account they will see in their profile.
function prefillUploadEmail() {
    const emailInput = document.getElementById('uploadEmail');
    if (!emailInput) return;
    if (currentUser && currentUser.email && !emailInput.value.trim()) {
        emailInput.value = currentUser.email;
    }
}

function setupUserUploadHandler() {
    const uploadForm = document.getElementById('userUploadForm');
    const uploadFileInput = document.getElementById('uploadFile');
    if (!uploadForm) return;

    if (uploadFileInput) {
        uploadFileInput.addEventListener('change', function() {
            renderSelectedUploadFilesPreview(uploadFileInput.files);
        });
    }

    uploadForm.addEventListener('submit', async function(e) {
        e.preventDefault();
        // Contribution uploads are public: no sign-in and no email verification
        // required. The typed email is the reward identity (points.js).

        let points;
        try {
            points = getPointsHelpers();
        } catch (error) {
            alert(error.message);
            return;
        }
        const uploadName = document.getElementById('uploadName').value.trim();
        const title = document.getElementById('uploadTitle').value;
        const course = document.getElementById('uploadCourse').value;
        const semester = document.getElementById('uploadSemester').value;
        const rawEmail = (document.getElementById('uploadEmail') || {}).value || '';
        const rewardEmail = points.normalizeRewardEmail(rawEmail);
        const selectedFiles = Array.from(document.getElementById('uploadFile').files || []);

        if (!uploadName) {
            alert('Please enter your name');
            return;
        }

        if (!rewardEmail) {
            alert('Please enter your email — it is used to credit your contribution points.');
            const emailInput = document.getElementById('uploadEmail');
            if (emailInput) emailInput.focus();
            return;
        }

        if (!points.isValidRewardEmail(rewardEmail)) {
            alert('Please enter a valid email address.');
            return;
        }

        const privacyConsentEl = document.getElementById('uploadPrivacyConsent');
        if (privacyConsentEl && !privacyConsentEl.checked) {
            alert('Please confirm your consent to process your Name and Email for moderation and +10 contributor points.');
            privacyConsentEl.focus();
            return;
        }

        const contentDeclarationEl = document.getElementById('uploadContentDeclaration');
        if (contentDeclarationEl && !contentDeclarationEl.checked) {
            alert('Please confirm the declaration that this is an authentic past educational document containing no private personal data or prohibited material.');
            contentDeclarationEl.focus();
            return;
        }

        if (!selectedFiles.length) {
            alert('Please select a PDF or images');
            return;
        }

        const imageFiles = selectedFiles.filter(isImageFile);
        const pdfFiles = selectedFiles.filter(isPdfFile);
        const unsupportedFiles = selectedFiles.filter(file => !isImageFile(file) && !isPdfFile(file));
        const maxFinalPdfSize = 10 * 1024 * 1024;

        if (unsupportedFiles.length) {
            alert('Only PDF, JPEG, PNG, or WebP files are allowed.');
            return;
        }

        if (pdfFiles.length > 1) {
            alert('Please select only one PDF file.');
            return;
        }

        if (pdfFiles.length === 1 && imageFiles.length > 0) {
            alert('Please upload either one PDF or multiple images, not both together.');
            return;
        }

        const statusDiv = document.getElementById('uploadStatus');
        const statusMessage = document.getElementById('uploadStatusMessage');
        const progressDiv = document.getElementById('uploadProgress');
        const progressBar = document.getElementById('uploadProgressBar');

        // Lightweight client-side abuse protection for the public form.
        const throttle = getUploadThrottleState();
        if (!throttle.allowed) {
            alert(throttle.message);
            return;
        }

        statusDiv.style.display = 'block';
        statusMessage.textContent = 'Preparing your submission...';
        progressDiv.style.display = 'block';
        progressBar.style.width = '10%';

        try {
            const userName = uploadName || (currentUser && (currentUser.displayName || currentUser.email)) || 'Anonymous';
            const userCourse = course || 'General';
            const userEmail = rewardEmail;

            let file;
            if (pdfFiles.length === 1) {
                file = pdfFiles[0];
                if (file.size > maxFinalPdfSize) {
                    throw new Error('PDF size exceeds 10MB. Please upload a smaller PDF.');
                }
            } else {
                if (!imageFiles.length) {
                    throw new Error('Please select one PDF or one or more images.');
                }

                statusMessage.textContent = 'Preparing images for PDF conversion...';
                progressBar.style.width = '30%';
                file = await convertImagesToPdfUnderLimit(imageFiles, maxFinalPdfSize, message => {
                    statusMessage.textContent = message;
                });
            }

            statusMessage.textContent = 'Uploading file to database...';
            progressBar.style.width = '60%';
            // Upload to gofile.io (CORS enabled, unlimited file storage)
            // First, get an available server
            const serverResponse = await fetch('https://api.gofile.io/servers');
            if (!serverResponse.ok) {
                throw new Error('Failed to get upload server');
            }

            const serverData = await serverResponse.json();
            if (serverData.status !== 'ok' || !serverData.data || !serverData.data.servers || serverData.data.servers.length === 0) {
                throw new Error('No upload servers available');
            }

            // Use the first available server
            const server = serverData.data.servers[0];
            const uploadUrl = `https://${server.name}.gofile.io/uploadFile`;

            // Now upload the file
            const formData = new FormData();
            formData.append('file', file);

            const response = await fetch(uploadUrl, {
                method: 'POST',
                body: formData
            });

            if (!response.ok) {
                throw new Error(`Upload failed with status ${response.status}`);
            }

            const result = await response.json();
            
            if (result.status !== 'ok' || !result.data || !result.data.downloadPage) {
                throw new Error('Upload failed: Invalid response from server');
            }

            // gofile.io returns downloadPage URL directly
            const fileUrl = result.data.downloadPage;

            progressBar.style.width = '90%';
            statusMessage.textContent = 'File uploaded successfully! Saving metadata...';

            // Save metadata to Firestore pendingUploads collection
            await ensureFirestore();
            const pendingUploadRef = await db.collection('pendingUploads').add({
                title: title,
                course: course,
                semester: semester,
                studentName: userName,
                studentCourse: userCourse,
                // Normalized reward identity — the admin approval credits the
                // +10 points to this email (see admin.js → approveSubmission).
                studentEmail: userEmail,
                email: userEmail,
                userId: currentUser ? currentUser.uid : '',
                fileName: file.name,
                mimeType: file.type || 'application/pdf',
                downloadUrl: fileUrl,
                fileSize: file.size,
                uploadedAt: firebase.firestore.FieldValue.serverTimestamp(),
                privacyConsent: true,
                contentDeclaration: true,
                consentVersion: '1.0',
                consentTimestamp: new Date().toISOString(),
                // Review state only. Points/ledger entries are written by the
                // admin panel inside a Firestore transaction — never here.
                status: points.SUBMISSION_STATUS.PENDING
            });
            recordUploadThrottle();

            // Best-effort email receipt via the Worker (Resend). The
            // submission itself is already saved — this is strictly a
            // notification and must never fail or delay the upload result.
            notifySubmissionReceived({
                submissionId: pendingUploadRef && pendingUploadRef.id ? pendingUploadRef.id : '',
                to: userEmail,
                title: title,
                course: course,
                semester: semester,
                studentName: userName
            });

            progressBar.style.width = '100%';
            statusMessage.innerHTML =
                '<strong class="text-success">✓ Submission received.</strong><br>' +
                'Your PYQ is currently under verification.<br>' +
                `<strong>${escapeUploadText(points.PYQ_UPLOAD_REWARD_POINTS)} points</strong> will be credited to ` +
                `<code>${escapeUploadText(rewardEmail)}</code> if your submission is approved.`;
            progressDiv.style.display = 'none';
            uploadForm.reset();
            renderSelectedUploadFilesPreview([]);
            prefillUploadEmail();

            // Hide success message after a few seconds (kept a little longer
            // now that it also explains the 10-point reward).
            setTimeout(() => {
                statusDiv.style.display = 'none';
            }, 9000);
        } catch (error) {
            console.error('Upload error:', error);
            statusMessage.innerHTML = `<strong class="text-danger">Error: ${error.message}</strong>`;
            progressDiv.style.display = 'none';
        }
    });
}

// Update UI for PYQ filters — PYQ-only P0: search & filters are free for everyone
function updatePyqFilterUI() {
    const panel = document.getElementById('pyqFilterPanel');
    if (!panel) return;
    panel.style.display = 'block';
    const hint = document.getElementById('filterHint');
    if (hint) {
        // Keep a friendly hint but never gate — just show count info
        hint.style.display = 'inline';
    }
    const badge = document.getElementById('pyqCountBadge');
    if (badge) {
        const total = (typeof filteredPyqs !== 'undefined' && filteredPyqs.length) ? filteredPyqs.length : (typeof allData !== 'undefined' && allData.pyqs ? allData.pyqs.length : 0);
        badge.textContent = total ? `${total} papers` : `${coursesList.length ? coursesList.length+' courses' : 'All PYQs free'}`;
    }
    updatePyqResultsBar();
}

function getSortValue() {
    const sel = document.getElementById('sortBy');
    return sel ? sel.value : 'newest';
}

function extractYearFromTitle(title) {
    const yearMatch = String(title || '').match(/\{(\d{4})/);
    return yearMatch ? parseInt(yearMatch[1], 10) : 0;
}

function getPyqTimestampValue(pyq) {
    const candidate = pyq && (pyq.createdAt || pyq.uploadedAt || pyq.addedAt);
    if (!candidate) return 0;
    if (typeof candidate.toDate === 'function') return candidate.toDate().getTime();
    const parsed = Date.parse(candidate);
    return Number.isFinite(parsed) ? parsed : 0;
}

function getRecentSortValue(pyq) {
    const timestamp = getPyqTimestampValue(pyq);
    if (timestamp) return timestamp;
    const sessionMatch = String(pyq && pyq.session ? pyq.session : '').match(/(\d{4})/);
    if (sessionMatch) return parseInt(sessionMatch[1], 10);
    return extractYearFromTitle((pyq && pyq.title) || '');
}

function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, function(char) {
        const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
        return entities[char] || char;
    });
}

function applyPyqSorting(list) {
    const sort = getSortValue();
    const arr = [...list];
    if (sort === 'popular') {
        return arr.sort((a,b) => (Number(b.views)||0) - (Number(a.views)||0) || getRecentSortValue(b) - getRecentSortValue(a));
    }
    if (sort === 'az') {
        return arr.sort((a,b) => String(a.title||'').localeCompare(String(b.title||'')));
    }
    if (sort === 'za') {
        return arr.sort((a,b) => String(b.title||'').localeCompare(String(a.title||'')));
    }
    if (sort === 'oldest') {
        return arr.sort((a,b) => getRecentSortValue(a) - getRecentSortValue(b));
    }
    // newest (default)
    return arr.sort((a,b) => getRecentSortValue(b) - getRecentSortValue(a));
}

function updatePyqResultsBar() {
    const bar = document.getElementById('pyqResultsBar');
    const countEl = document.getElementById('pyqResultsCount');
    const chipsEl = document.getElementById('activeFilterChips');
    if (!bar || !countEl || !chipsEl) return;
    const hasFilters = typeof hasActivePyqFilters === 'function' ? hasActivePyqFilters() : false;
    const searchTerm = (document.getElementById('searchInput') && document.getElementById('searchInput').value.trim()) || '';
    const total = (typeof filteredPyqs !== 'undefined') ? filteredPyqs.length : 0;
    if (!hasFilters && !searchTerm) {
        bar.style.display = 'none';
        return;
    }
    bar.style.display = 'block';
    countEl.textContent = total;
    // build chips
    const chips = [];
    if (searchTerm) chips.push(`<span class="filter-chip"><i class="fas fa-search"></i> “${escapeHtml(searchTerm)}”</span>`);
    try {
        const f = getPyqFilterState();
        if (f.course) {
            const label = document.getElementById('filterCourse')?.selectedOptions[0]?.textContent?.trim() || f.course;
            chips.push(`<span class="filter-chip"><i class="fas fa-graduation-cap"></i> ${escapeHtml(label)}</span>`);
        }
        if (f.type) chips.push(`<span class="filter-chip">${escapeHtml(DSMNRUDocumentTypes.label(f.type))}</span>`);
        if (f.year) chips.push(`<span class="filter-chip"><i class="fas fa-layer-group"></i> ${escapeHtml(f.year)}</span>`);
        if (f.session) chips.push(`<span class="filter-chip"><i class="fas fa-calendar"></i> ${escapeHtml(f.session)}</span>`);
        const sortLabel = document.getElementById('sortBy')?.selectedOptions[0]?.textContent?.trim();
        if (sortLabel) chips.push(`<span class="filter-chip sort-chip"><i class="fas fa-sort"></i> ${escapeHtml(sortLabel)}</span>`);
    } catch(e){}
    chipsEl.innerHTML = chips.join('') || '<span class="text-muted small">No filters</span>';
}

document.addEventListener('DOMContentLoaded', function() {
    // Initialize modals
    const pdfModal = new bootstrap.Modal(document.getElementById('pdfModal'));
    const shareModal = new bootstrap.Modal(document.getElementById('shareModal'));
    const pdfViewer = document.getElementById('pdfViewer');
    const downloadBtn = document.getElementById('downloadBtn');
    const shareLink = document.getElementById('shareLink');
    const copyLinkBtn = document.getElementById('copyLinkBtn');
    const pyqList = document.getElementById('pyqList');

    document.getElementById('pdfModal').addEventListener('hidden.bs.modal', function() {
        pdfViewer.src = '';
    });

    // Global data storage
    let allData = { pyqs: [] };
    let filteredPyqs = [];

    const serverPageSize = 20;
    let pyqLastVisible = null;
    let pyqHasMore = true;

    // Pagination variables for PYQs
    let currentPage = 1;
    const itemsPerPage = 20;

    // Tracks the active server-side search (for Load More of search results)
    let searchState = null;
    let searchRequestId = 0;
    let searchAbortController = null;

    // Function to extract year from title
    function extractYearFromTitle(title) {
        const yearMatch = title.match(/\{(\d{4})/);
        return yearMatch ? parseInt(yearMatch[1]) : 0;
    }

    // Items returned by the API are already sorted server-side.
    // Keep the name for compatibility but only normalize fields here.
    function processAndSortItems(items) {
        return items.map(item => normalizePyqMetadata({
            ...item,
            year: extractYearFromTitle(item.title || '')
        }));
    }

    function normalizePyqMetadata(pyq) {
        const parsedViews = Number(pyq && pyq.views);

        return {
            ...pyq,
            views: Number.isFinite(parsedViews) && parsedViews >= 0 ? Math.floor(parsedViews) : 0
        };
    }

    function getPyqSemesterValue(pyq) {
        const semesterValue = (pyq && (pyq.semester || pyq.sem || pyq.sessionSemester)) ? String(pyq.semester || pyq.sem || pyq.sessionSemester).trim().toLowerCase() : '';
        if (semesterValue) return semesterValue;

        const title = (pyq && pyq.title) ? String(pyq.title).toLowerCase() : '';
        const semesterMatch = title.match(/\b(1st|2nd|3rd|4th|5th|6th|7th|8th)\b/);
        return semesterMatch ? semesterMatch[1] : '';
    }

    function getPyqFilterState() {
        const course = document.getElementById('filterCourse');
        const year = document.getElementById('filterYear');
        const session = document.getElementById('filterSession');

        return {
            type: document.getElementById('filterType')?.value || '',
            course: course ? normalizeForCompare(course.value) : '',
            year: year ? year.value.trim().toLowerCase() : '',
            session: session ? session.value.trim().toLowerCase() : ''
        };
    }

    // Normalize strings for reliable comparisons (remove dots/spaces/punctuation)
    function normalizeForCompare(str) {
        if (!str) return '';
        try {
            return String(str).toLowerCase().trim().replace(/[\.\s\-_&\(\),]+/g, '').replace(/[^a-z0-9]/g, '');
        } catch (e) {
            return '';
        }
    }

    // Populate Course filter options dynamically from loaded PYQs (keeps user options in-sync with data)
    function populateCourseFilter() {
        const select = document.getElementById('filterCourse');
        if (!select || !allData.pyqs || !allData.pyqs.length) return;

        const knownMap = {
            'bcom': 'B.Com.',
            'ba': 'B.A.',
            'bsc': 'B.Sc.',
            'btech': 'B.Tech',
            'ma': 'M.A.',
            'mcom': 'M.Com.',
            'msc': 'M.Sc.',
            'mtech': 'M.Tech'
        };

        const found = new Map();
        allData.pyqs.forEach(pyq => {
            const raw = (pyq.course || pyq.category || '').toString().trim();
            const fromTitle = (pyq.title || '').toString();
            let key = normalizeForCompare(raw);
            if (!key) {
                // attempt to infer from title using knownMap keys
                const titleLower = fromTitle.toLowerCase();
                Object.keys(knownMap).some(token => {
                    if (titleLower.includes(token) || titleLower.includes(token.replace(/([a-z])/g, '$1.'))) {
                        key = token;
                        return true;
                    }
                    return false;
                });
            }
            if (key) {
                const display = raw || knownMap[key] || key.toUpperCase();
                if (!found.has(key)) found.set(key, display);
            }
        });

        // Append dynamic options (preserve existing built-in options)
        // Remove previously appended dynamic options first
        Array.from(select.querySelectorAll('option[data-generated="true"]')).forEach(o => o.remove());

        const sorted = Array.from(found.entries()).sort((a,b)=> a[1].localeCompare(b[1]));
        sorted.forEach(([key, display]) => {
            // Skip if matches the empty placeholder or existing values
            const exists = Array.from(select.options).some(opt => normalizeForCompare(opt.value) === key);
            if (exists) return;
            const opt = document.createElement('option');
            opt.value = display; // keep human-readable value but we'll normalize when reading
            opt.textContent = display;
            opt.setAttribute('data-generated', 'true');
            select.appendChild(opt);
        });
    }

    function hasActivePyqFilters() {
        const filters = getPyqFilterState();
        return !!(filters.type || filters.course || filters.year || filters.session);
    }
    // Used by the top-level results bar (defined outside this DOMContentLoaded).
    window.hasActivePyqFilters = hasActivePyqFilters;
    window.getPyqFilterState = getPyqFilterState;

    function clearPyqFilters(resetResults = true) {
        const course = document.getElementById('filterCourse');
        const year = document.getElementById('filterYear');
        const session = document.getElementById('filterSession');
        const searchInput = document.getElementById('searchInput');
        const sortSel = document.getElementById('sortBy');

        if (course) course.value = '';
        if (year) year.value = '';
        if (session) session.value = '';
        if (document.getElementById('filterType')) document.getElementById('filterType').value = '';
        if (searchInput) searchInput.value = '';
        if (sortSel) sortSel.value = 'newest';

        if (resetResults && allData.pyqs.length) {
            filteredPyqs = applyPyqSorting([...allData.pyqs]);
            currentPage = 1;
            updatePyqResultsBar();
            renderPYQs();
        }
    }

    window.clearPyqFilters = function() {
        clearPyqFilters(true);
    };

    async function loadCollectionPage(collectionName, append = false) {
        const isPyq = collectionName === 'pyqs';
        if (!isPyq) return;

        // Server-side pagination via the Worker API — the Worker serves the
        // page from its KV-cached search index (zero Firestore reads).
        const pageToLoad = append
            ? Math.floor(allData.pyqs.length / serverPageSize) + 1
            : 1;
        const sort = getSortValue();

        try {
            const result = await fetchPyqsPageCached(pageToLoad, serverPageSize, sort);
            const pageItems = processAndSortItems(result.items || []);

            allData.pyqs = append ? [...allData.pyqs, ...pageItems] : pageItems;
            filteredPyqs = [...allData.pyqs];
            pyqHasMore = pageToLoad < (result.totalPages || 1);
        } catch (error) {
            console.error('Error loading pyqs page from API:', error);
            if (!append) {
                showEmptyState('pyqList', 'Error loading question papers. Please try again.');
            }
        }
    }

    async function bootstrapContent() {
        if (!document.getElementById('pyqList')) {
            return;
        }

        try {
            await loadCollectionPage('pyqs');
            // Apply current sort (P0)
            try { filteredPyqs = applyPyqSorting([...filteredPyqs]); } catch(e){}
            loadHomepageSections();

            // Populate filter options based on loaded PYQs
            populateCourseFilter();

            renderPYQs(filteredPyqs);
            setupEventListeners();
            updatePyqFilterUI();
        } catch (error) {
            console.error('Error loading data from Firestore:', error);
            showEmptyState('pyqList', 'Error loading question papers');
        }
    }

    bootstrapContent();

    setupUserUploadHandler();

    // Load and render contributors from the Worker API (KV-cached, long TTL)
    async function loadContributors() {
        try {
            const contributors = await fetchContributors();
            if (Array.isArray(contributors)) {
                renderContributors(contributors);
            }
        } catch (error) {
            console.error('Error loading contributors from API:', error);
        }
    }

    function renderContributors(contributors) {
                const contributorsGrid = document.getElementById('contributorsGrid');
                if (!contributorsGrid) return;

                contributorsGrid.innerHTML = '';
                
                (contributors || []).forEach(rawContributor => {
                    const contributor = (window.DSMNRUPoints && typeof window.DSMNRUPoints.toPublicContributor === 'function')
                        ? window.DSMNRUPoints.toPublicContributor(rawContributor)
                        : {
                            name: String((rawContributor && rawContributor.name) || '').replace(/@[^\s]+/g, ''),
                            avatar: (rawContributor && rawContributor.avatar) || '',
                            role: (rawContributor && rawContributor.role) || '',
                            points: Number(rawContributor && rawContributor.points) || 0
                        };
                    if (!contributor) return;
                    const card = document.createElement('div');
                    card.className = 'contributor-card';
                    const pointsHtml = contributor.points > 0
                        ? `<p class="contributor-points small mb-0 mt-1"><i class="fas fa-trophy me-1" aria-hidden="true"></i>${escapeHtml(String(contributor.points))} pts</p>`
                        : '';
                    card.innerHTML = `
                        <div class="contributor-avatar" aria-hidden="true">${escapeHtml(contributor.avatar || '')}</div>
                        <h5>${escapeHtml(contributor.name || '')}</h5>
                        <p class="contributor-role">${escapeHtml(contributor.role || '')}</p>
                        ${pointsHtml}
                    `;
                    contributorsGrid.appendChild(card);
                });

                // Add the "Join our team" card at the end
                const joinCard = document.createElement('div');
                joinCard.className = 'contributor-more';
                joinCard.innerHTML = `
                    <div class="more-avatar">+</div>
                    <h5>Join our team!</h5>
                    <p class="contributor-role">Become a contributor</p>
                `;
                contributorsGrid.appendChild(joinCard);
    }

    function escapeHtml(value) {
        return String(value || '').replace(/[&<>"']/g, function(char) {
            const entities = {
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;'
            };

            return entities[char] || char;
        });
    }

    function getPyqTimestampValue(pyq) {
        const candidate = pyq && (pyq.createdAt || pyq.uploadedAt || pyq.addedAt);
        if (!candidate) {
            return 0;
        }

        if (typeof candidate.toDate === 'function') {
            return candidate.toDate().getTime();
        }

        const parsed = Date.parse(candidate);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    function getRecentSortValue(pyq) {
        const timestamp = getPyqTimestampValue(pyq);
        if (timestamp) {
            return timestamp;
        }

        const sessionMatch = String(pyq && pyq.session ? pyq.session : '').match(/(\d{4})/);
        if (sessionMatch) {
            return parseInt(sessionMatch[1], 10);
        }

        return extractYearFromTitle((pyq && pyq.title) || '');
    }

    async function fetchCourseCatalog() {
        // Reuse the single shared courses.json request (loadCourses) instead of
        // issuing a second cache:'no-store' fetch on the homepage.
        const courses = await loadCourses();
        if (courses.length) return courses;
        return ['B.A.', 'B.Com', 'B.Tech', 'B.Ed.', 'B.V.A.', 'BPO', 'D.Pharm', 'MBA', 'MCA', 'M.Tech'];
    }

    function renderCompactPyqList(containerId, items, emptyMessage) {
        const container = document.getElementById(containerId);
        if (!container) {
            return;
        }

        const list = Array.isArray(items) ? items : [];
        if (!list.length) {
            container.innerHTML = `
                <div class="empty-state empty-state-compact">
                    <i class="fas fa-folder-open"></i>
                    <p>${escapeHtml(emptyMessage)}</p>
                </div>
            `;
            return;
        }

        container.innerHTML = list.map(item => {
            const primaryFile = getPyqPrimaryLink(item);
            const secondaryFile = getPyqSecondaryLink(item);
            const targetFile = primaryFile || secondaryFile;
            const safeTitle = escapeJsString(item.title || 'Document');
            const safeId = escapeJsString(item.id || '');
            const views = Number.isFinite(Number(item.views)) ? Number(item.views) : 0;
            const metaParts = [item.course, item.semester ? `${item.semester} sem` : '', item.session].filter(Boolean);

            return `
                <article class="mini-pyq-card">
                    <div class="mini-pyq-copy">
                        <h4>${escapeHtml(item.title || 'Document')}</h4>
                        <p>${escapeHtml(metaParts.join(' • ') || 'No course metadata')}</p>
                    </div>
                    <div class="mini-pyq-actions">
                        <span class="mini-pyq-views"><i class="fas fa-eye"></i> ${views}</span>
                        <a href="${getPyqDetailsUrl(item)}" class="btn btn-sm btn-outline-info"><i class="fas fa-eye me-1"></i> View Details</a>
                    </div>
                </article>
            `;
        }).join('');
    }

    async function loadHomepageSections() {
        const courseCardsContainer = document.getElementById('courseCards');
        const recentContainer = document.getElementById('recentlyAddedList');
        const trendingContainer = document.getElementById('trendingList');

        if (!courseCardsContainer && !recentContainer && !trendingContainer) {
            return;
        }

        if (courseCardsContainer) {
            courseCardsContainer.innerHTML = `
                <div class="skeleton-grid">
                    <div class="skeleton-card"></div>
                    <div class="skeleton-card"></div>
                    <div class="skeleton-card"></div>
                    <div class="skeleton-card"></div>
                </div>
            `;
        }

        if (recentContainer) {
            showLoading('recentlyAddedList');
        }

        if (trendingContainer) {
            showLoading('trendingList');
        }

        try {
            // Homepage data comes from the Worker API — a single KV-cached
            // payload with recent, trending, course counts and stats.
            // Zero Firestore reads for the frontend.
            const [courseNames, homepage] = await Promise.all([
                fetchCourseCatalog().catch(() => []),
                fetchHomepage().catch(() => null)
            ]);

            const recentItems = (homepage && homepage.recent) || [];
            const trendingItems = (homepage && homepage.trending) || [];
            const courseCounts = (homepage && homepage.courseCounts) || [];

            if (courseCardsContainer) {
                renderCourseCardsFromCounts(courseNames, courseCounts);
            }
            if (recentContainer) {
                renderCompactPyqList('recentlyAddedList', recentItems, 'No recently added question papers yet.');
            }
            if (trendingContainer) {
                renderCompactPyqList('trendingList', trendingItems, 'No trending papers yet.');
            }
        } catch (error) {
            console.error('Unable to load homepage sections:', error);
            if (courseCardsContainer) {
                courseCardsContainer.innerHTML = '<div class="empty-state empty-state-compact"><i class="fas fa-graduation-cap"></i><p>Course cards are unavailable right now.</p></div>';
            }
            if (recentContainer) {
                showEmptyState('recentlyAddedList', 'Recently added papers are unavailable right now.');
            }
            if (trendingContainer) {
                showEmptyState('trendingList', 'Trending papers are unavailable right now.');
            }
        }
    }

    // Render course cards from the Worker's courseCounts payload
    function renderCourseCardsFromCounts(courseNames, courseCounts) {
        const container = document.getElementById('courseCards');
        if (!container) return;

        const countsMap = new Map(
            (courseCounts || []).map(c => [normalizeForCompare(c.course || ''), Number(c.count) || 0])
        );

        const uniqueCourses = Array.from(new Set((courseNames || []).filter(Boolean).map(course => String(course).trim())))
            .map(label => {
                const key = normalizeForCompare(label);
                return {
                    label,
                    count: countsMap.get(key) || 0
                };
            })
            .filter(course => course.label)
            .sort((a, b) => a.label.localeCompare(b.label));

        container.innerHTML = uniqueCourses.map(course => `
            <button type="button" class="course-card" data-course="${escapeJsString(course.label)}">
                <span class="course-card-label">${escapeHtml(course.label)}</span>
                <strong>${course.count}</strong>
                <small>question paper${course.count === 1 ? '' : 's'}</small>
            </button>
        `).join('');

        container.querySelectorAll('.course-card').forEach(button => {
            button.addEventListener('click', function() {
                window.jumpToCourse(this.getAttribute('data-course') || '');
            });
        });
    }

    window.jumpToCourse = function(courseLabel) {
        const courseSelect = document.getElementById('filterCourse');
        if (courseSelect) {
            courseSelect.value = courseLabel || '';
        }

        const pyqTab = document.getElementById('nav-pyq-tab');
        if (pyqTab) {
            pyqTab.click();
        }

        // PYQ-only: no login gate
        performSearch();
        // smooth scroll to papers
        const section = document.getElementById('pyqs-section');
        if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    // Load contributors only on pages that render the contributors grid.
    if (document.getElementById('contributorsGrid')) {
        loadContributors();
    }

    // Build the markup for one PYQ card. Kept as a pure string (same markup as
    // before) so it can be parsed into DOM nodes by the chunked renderer below.
    // NOTE: no per-item animation-delay — appended items appear immediately
    // (the short entrance animation only applies to the first-render batch via
    // the `initial-render` class on the list; see styles.css).
    function buildPyqCardHtml(pyq) {
        const viewCount = Number.isFinite(Number(pyq.views)) ? Number(pyq.views) : 0;
        // Build pills from document type and optional academic metadata
        const pills = [];
        if (pyq.course) pills.push(`<span class="meta-tag course"><i class="fas fa-graduation-cap"></i> ${escapeHtml(pyq.course)}</span>`);
        pills.push(`<span class="meta-tag">${escapeHtml(DSMNRUDocumentTypes.label(pyq.type))}</span>`);
        if (pyq.semester) pills.push(`<span class="meta-tag semester"><i class="fas fa-layer-group"></i> ${escapeHtml(pyq.semester)}</span>`);
        if (pyq.session) pills.push(`<span class="meta-tag"><i class="fas fa-calendar"></i> ${escapeHtml(pyq.session)}</span>`);
        if (pyq.branch) pills.push(`<span class="meta-tag"><i class="fas fa-code-branch"></i> ${escapeHtml(pyq.branch)}</span>`);
        if (!pills.length && pyq.title) {
            // fallback: try to extract from title
            const sem = getPyqSemesterValue(pyq);
            if (sem) pills.push(`<span class="meta-tag semester">${escapeHtml(sem)}</span>`);
        }

        return `
            <li class="pyq-item">
                <div class="pyq-info">
                    <div class="pdf-icon">
                        <i class="fas fa-file-pdf"></i>
                    </div>
                    <div class="pyq-details">
                        <h3 class="pyq-title"><a href="${getPyqDetailsUrl(pyq)}" style="color:inherit; text-decoration:none;">${escapeHtml(pyq.title)}</a></h3>
                        <div class="syllabus-meta" style="margin-bottom:8px;">${pills.join('')}</div>
                        <div class="pyq-meta" style="margin-bottom:10px; display:flex; gap:12px; flex-wrap:wrap; align-items:center; font-size:13px; color: var(--color-text-secondary);">
                            <span><i class="fas fa-eye"></i> ${viewCount} views</span>
                            ${pyq.branch ? `<span><i class="fas fa-code-branch"></i> ${escapeHtml(pyq.branch)}</span>` : ''}
                        </div>
                        <div class="pyq-actions">
                            <a href="${getPyqDetailsUrl(pyq)}" class="btn btn-action btn-preview"><i class="fas fa-eye"></i> View Details</a>
                        </div>
                    </div>
                </div>
            </li>
        `;
    }

    // ── Non-blocking list rendering ──────────────────────────────────────
    // Previously the whole page of cards was concatenated into one giant
    // string and inserted synchronously, which parsed 400–600 nodes and laid
    // the list out in a single long task (the freeze after Load More/search).
    // Cards are now built into an off-DOM container and moved into the list in
    // small batches across animation frames, so every frame stays short and
    // the main thread remains responsive. A render token cancels any in-flight
    // render superseded by a newer one (search/filter/clear).
    let pyqRenderToken = 0;
    let hasInitialPyqRenderOccurred = false;
    const PYQ_RENDER_BATCH = 6;

    function _rafAsync() {
        return new Promise(resolve => {
            if (typeof window.requestAnimationFrame === 'function') {
                window.requestAnimationFrame(() => resolve());
            } else {
                setTimeout(resolve, 0);
            }
        });
    }

    function renderPYQs(/* pyqs arg retained for call-site compatibility */) {
        const startIndex = (currentPage - 1) * itemsPerPage;
        const endIndex = startIndex + itemsPerPage;
        const pyqsToRender = filteredPyqs.slice(startIndex, endIndex);

        if (!pyqsToRender.length) {
            pyqRenderToken++;
            if (currentPage === 1) {
                showEmptyState('pyqList', 'No question papers found matching your criteria');
            }
            document.getElementById('loadMoreBtn').style.display = 'none';
            updatePyqFilterUI();
            return;
        }

        // Replace vs append: page 1 (search/filter/sort/clear/bootstrap)
        // rebuilds the list; Load More (currentPage > 1) appends.
        const isReplace = currentPage === 1;
        // The short entrance animation only plays for the very first visible
        // batch of the session. Newly appended / searched cards appear
        // instantly with no delay and no re-animated stagger.
        const animateThisRender = isReplace && !hasInitialPyqRenderOccurred;
        if (isReplace) {
            pyqList.innerHTML = '';
        }
        pyqList.classList.toggle('initial-render', animateThisRender);

        // Update the Load More control and results bar immediately — the list
        // fills in on subsequent frames without blocking these UI updates.
        updateLoadMoreButton(endIndex);
        updatePyqFilterUI();

        const myToken = ++pyqRenderToken;

        // Build all card markup once (cheap string work), then parse it into a
        // detached container so nodes can be moved in batches.
        const detached = document.createElement('div');
        detached.innerHTML = pyqsToRender.map(buildPyqCardHtml).join('');
        const nodes = Array.from(detached.children);

        (async () => {
            let offset = 0;
            while (offset < nodes.length) {
                if (myToken !== pyqRenderToken) return; // superseded
                const slice = nodes.slice(offset, offset + PYQ_RENDER_BATCH);
                const frag = document.createDocumentFragment();
                slice.forEach(node => frag.appendChild(node));
                pyqList.appendChild(frag);
                offset += PYQ_RENDER_BATCH;
                // Yield to the browser between batches.
                // eslint-disable-next-line no-await-in-loop
                await _rafAsync();
            }
            if (myToken !== pyqRenderToken) return;
            if (animateThisRender) {
                hasInitialPyqRenderOccurred = true;
                // Drop the animation class shortly after the entrance so
                // later appended items are never animated/delayed.
                setTimeout(() => {
                    if (myToken === pyqRenderToken) pyqList.classList.remove('initial-render');
                }, 600);
            } else {
                pyqList.classList.remove('initial-render');
            }
        })();
    }

    function updateLoadMoreButton(endIndex) {
        const loadMoreBtn = document.getElementById('loadMoreBtn');
        if (!loadMoreBtn) return;
        const searchTerm = document.getElementById('searchInput').value.trim();
        const filtersActive = hasActivePyqFilters();
        const moreSearchPages = searchState && searchState.page < searchState.totalPages;
        if (endIndex < filteredPyqs.length || moreSearchPages || (!searchTerm && !filtersActive && pyqHasMore)) {
            loadMoreBtn.style.display = 'inline-block';
        } else {
            loadMoreBtn.style.display = 'none';
        }
    }

    function normalizePyqLink(value) {
        if (value === undefined || value === null) {
            return '';
        }

        const text = String(value).trim();
        if (!text || text.toLowerCase() === 'null') {
            return '';
        }

        return text;
    }

    function getPyqPrimaryLink(pyq) {
        return normalizePyqLink(pyq && (pyq.file || pyq.server1));
    }

    function getPyqSecondaryLink(pyq) {
        return normalizePyqLink(pyq && (pyq.file2 || pyq.server2));
    }

    function escapeJsString(value) {
        return (value || '')
            .toString()
            .replace(/\\/g, '\\\\')
            .replace(/'/g, "\\'")
            .replace(/\r?\n/g, ' ');
    }

    function showEmptyState(containerId, message) {
        const isPyqList = containerId === 'pyqList';
        document.getElementById(containerId).innerHTML = `
            <div class="empty-state">
                <i class="fas fa-search"></i>
                <p>${message}</p>
                ${isPyqList ? `
                <div class="d-flex flex-wrap gap-2 justify-content-center mt-3">
                    <button class="btn btn-primary btn-sm" onclick="openRequestPyqModal()"><i class="fas fa-plus me-1"></i> Request this PYQ</button>
                    <button class="btn btn-outline-light btn-sm" onclick="clearPyqFilters()"><i class="fas fa-undo me-1"></i> Clear filters</button>
                    <button class="btn btn-outline-light btn-sm" onclick="document.getElementById('searchInput').value=''; performSearch();"><i class="fas fa-broom me-1"></i> Clear search</button>
                </div>
                <p class="small text-muted mt-2" style="opacity:0.7;">Can't find it? Request it and contributors will try to upload.</p>
                ` : ''}
            </div>
        `;
    }

    function setupEventListeners() {
        // Search functionality with debounce to limit server reads
        const searchInput = document.getElementById('searchInput');
        // debounce helper: ensures the wrapped function runs after `wait` ms of inactivity
        function debounce(fn, wait) {
            let timer = null;
            return function(...args) {
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => {
                    timer = null;
                    try { fn.apply(this, args); } catch (e) { console.error(e); }
                }, wait);
            };
        }

        const debouncedSearch = debounce(() => {
            if (typeof window.performSearch === 'function') window.performSearch();
        }, 1000);

        if (searchInput) searchInput.addEventListener('input', debouncedSearch);

        const filterCourse = document.getElementById('filterCourse');
        const filterYear = document.getElementById('filterYear');
        const filterSession = document.getElementById('filterSession');
        const sortBy = document.getElementById('sortBy');
        // PYQ-only P0: filters & sort are free for everyone — no gating
        const triggerFilterSearch = () => {
            performSearch();
        };

        const filterType = document.getElementById('filterType');
        if (filterType) {
            const plural = { pyq: 'PYQs', form: 'Forms', scholarship: 'Scholarships', notice: 'Notices' };
            filterType.innerHTML = '<option value="">All</option>' + DSMNRUDocumentTypes.values.map(type =>
                `<option value="${type}">${plural[type] || DSMNRUDocumentTypes.label(type)}</option>`).join('');
            filterType.addEventListener('change', () => {
                // Changing category must not leave a hidden PYQ constraint
                // excluding documents that correctly have no academic metadata.
                if (filterType.value && filterType.value !== 'pyq') {
                    if (filterCourse) filterCourse.value = '';
                    if (filterYear) filterYear.value = '';
                    if (filterSession) filterSession.value = '';
                }
                triggerFilterSearch();
            });
        }
        if (filterCourse) filterCourse.addEventListener('change', triggerFilterSearch);
        if (filterYear) filterYear.addEventListener('change', triggerFilterSearch);
        if (filterSession) filterSession.addEventListener('change', triggerFilterSearch);
        if (sortBy) sortBy.addEventListener('change', function(){
            // re-apply sorting instantly without server fetch if no search/filters
            const searchTerm = document.getElementById('searchInput').value.trim();
            const filtersActive = hasActivePyqFilters();
            if (!searchTerm && !filtersActive && filteredPyqs.length) {
                filteredPyqs = applyPyqSorting(filteredPyqs);
                currentPage = 1;
                renderPYQs();
            } else {
                performSearch();
            }
        });



        // Load More button for PYQs — gated: beyond first page requires login + verified
        document.getElementById('loadMoreBtn').addEventListener('click', async function() {
            if (!currentUser) {
                openSearchGateModal();
                return;
            }
            if (requiresEmailVerification(currentUser)) {
                showEmailVerificationPrompt();
                return;
            }
            const searchTerm = document.getElementById('searchInput').value.trim();
            const filtersActive = hasActivePyqFilters();

            // Load more search results from the Worker API
            if ((searchTerm || filtersActive) && searchState) {
                if (searchState.page < searchState.totalPages) {
                    try {
                        const nextPage = searchState.page + 1;
                        const result = await searchPyqs(buildSearchParams(
                            searchState.query, searchState.filters, searchState.sort, nextPage, itemsPerPage
                        ));
                        const more = processAndSortItems(result.items || []);
                        filteredPyqs = [...filteredPyqs, ...more];
                        searchState.page = result.page || nextPage;
                        searchState.totalPages = result.totalPages || searchState.totalPages;
                        searchState.total = result.total || searchState.total;
                    } catch (err) {
                        if (err && err.name === 'AbortError') {
                            return;
                        }
                        console.error('Load more search results failed:', err);
                    }
                }
                currentPage++;
                renderPYQs();
                return;
            }

            if (pyqHasMore) {
                await loadCollectionPage('pyqs', true);
            }
            currentPage++;
            renderPYQs();
        });

        // Copy link button
        if (copyLinkBtn) copyLinkBtn.addEventListener('click', function() {
            shareLink.select();
            document.execCommand('copy');

            const originalText = copyLinkBtn.innerHTML;
            copyLinkBtn.innerHTML = '<i class="fas fa-check"></i> Copied!';
            setTimeout(() => {
                copyLinkBtn.innerHTML = originalText;
            }, 2000);
        });

        // Tab switching — guarded (tabs may not exist on every page)
        const _tabs = document.querySelectorAll('[data-bs-toggle="tab"]');
        if (_tabs && _tabs.length) {
            _tabs.forEach(tab => {
                tab.addEventListener('shown.bs.tab', function(event) {
                    const targetTab = event.target.getAttribute('data-bs-target');
                    const _searchInput = document.getElementById('searchInput');
                    if (_searchInput) _searchInput.value = '';
                    if (typeof performSearch === 'function') try { performSearch(); } catch(e){}
                });
            });
        }
    }

    // Build API search params from the current UI state.
    // NOTE: the frontend "Year" dropdown is actually the Semester selector,
    // so we map it to the API `semester` parameter.
    function buildSearchParams(searchTerm, filters, sort, page, limit) {
        const params = { page: String(page), limit: String(limit), sort: sort || 'newest' };
        if (searchTerm) params.q = searchTerm;
        if (filters.type) params.type = filters.type;
        if (filters.course) params.course = filters.course;
        if (filters.year) params.semester = filters.year;
        if (filters.session) params.session = filters.session;
        return params;
    }

    // Search function — gated (existing behavior), but searches now run
    // server-side in the Worker against its KV-cached search index.
    // No full Firestore collection reads.
    window.performSearch = async function() {
        // Make sure auth state is known before applying the login gate so a
        // signed-in returning visitor is not asked to log in during lazy SDK
        // load (which would otherwise read currentUser === null).
        await ensureFirebase();
        const rawSearch = (document.getElementById('searchInput') && document.getElementById('searchInput').value) || '';
        const searchTerm = rawSearch.toLowerCase().trim();
        const queryForApi = searchTerm.length >= 2 ? searchTerm : '';
        const filters = getPyqFilterState();
        const filtersActive = hasActivePyqFilters();

        // 🔒 GATE: search & filters require login (existing behavior preserved)
        if ((searchTerm || filtersActive) && !currentUser) {
            openSearchGateModal();
            return;
        }
        // 🔒 Email verification gate — unverified cannot search
        if (currentUser && requiresEmailVerification(currentUser)) {
            showEmailVerificationPrompt();
            return;
        }

        // Homepage is PYQ-only (no tabs). Ignore leftover nav-link targets.
        const activeTabEl = document.querySelector('.nav-link.active');
        const activeTab = activeTabEl ? activeTabEl.getAttribute('data-bs-target') : '#nav-pyq';
        if (activeTab && activeTab !== '#nav-pyq') {
            return;
        }

        if (!queryForApi && !filtersActive) {
            if (searchAbortController) {
                try { searchAbortController.abort(); } catch (e) { /* ignore */ }
                searchAbortController = null;
            }
            searchRequestId += 1;
            filteredPyqs = applyPyqSorting([...allData.pyqs]);
            currentPage = 1;
            searchState = null;
            updatePyqResultsBar();
            renderPYQs();
            return;
        }

        showLoading('pyqList');
        const sort = getSortValue();
        const requestId = ++searchRequestId;
        if (searchAbortController) {
            try { searchAbortController.abort(); } catch (e) { /* ignore */ }
        }
        searchAbortController = new AbortController();
        const thisController = searchAbortController;

        try {
            const result = await searchPyqs(
                buildSearchParams(queryForApi, filters, sort, 1, itemsPerPage),
                { signal: thisController.signal }
            );
            if (requestId !== searchRequestId) return;
            const items = processAndSortItems((result && result.items) || []);
            filteredPyqs = items;
            searchState = {
                query: queryForApi,
                filters,
                sort,
                page: result.page || 1,
                totalPages: result.totalPages || 1,
                total: result.total || 0
            };
            currentPage = 1;
            updatePyqResultsBar();
            renderPYQs();
        } catch (err) {
            if (requestId !== searchRequestId || (err && err.name === 'AbortError')) {
                return;
            }
            console.error('Search failed:', err);
            showEmptyState('pyqList', 'Search is temporarily unavailable. Please try again.');
        } finally {
            if (searchAbortController === thisController) {
                searchAbortController = null;
            }
            if (requestId === searchRequestId) {
                const listEl = document.getElementById('pyqList');
                if (listEl && listEl.querySelector('.loading-skeleton')) {
                    console.error('Search finished but the list was still in a loading state — showing an error.');
                    showEmptyState('pyqList', 'Search is temporarily unavailable. Please try again.');
                }
            }
        }
    };



    // PDF view function
    window.previewPDF = function(filePath, title) {
        if (!filePath || filePath === 'null') {
            alert('No document link available.');
            return;
        }

        if (isDirectPdfUrl(filePath) && !isMediaFireUrl(filePath)) {
            pdfViewer.src = filePath;
            document.getElementById('pdfModalLabel').textContent = title || 'Document Preview';
            pdfModal.show();
            return;
        }

        window.open(filePath, '_blank', 'noopener,noreferrer');
    };

    function incrementPyqViews(pyqId) {
        if (!pyqId) {
            return;
        }

        ensureFirestore().then(() => {
            const incrementValue = firebase.firestore.FieldValue.increment(1);
            return db.collection('pyqs').doc(pyqId).set({ views: incrementValue }, { merge: true });
        }).catch(error => {
                console.warn('Unable to increment views:', error.message);
            });

        allData.pyqs = allData.pyqs.map(item => {
            if (item.id !== pyqId) {
                return item;
            }

            return {
                ...item,
                views: (Number(item.views) || 0) + 1
            };
        });

        filteredPyqs = filteredPyqs.map(item => {
            if (item.id !== pyqId) {
                return item;
            }

            return {
                ...item,
                views: (Number(item.views) || 0) + 1
            };
        });
    }

    window.openPyqDocument = async function(pyqId, filePath, title) {
        await ensureFirebase();
        if (!currentUser) {
            openSearchGateModal();
            return;
        }
        if (requiresEmailVerification(currentUser)) {
            showEmailVerificationPrompt();
            return;
        }
        incrementPyqViews(pyqId);
        // call original preview without re-gating (avoid double check)
        _origPreviewPDF(filePath, title);
    };
    // also gate direct preview wrapper for related cards
    const _origPreviewPDF = window.previewPDF;
    window.previewPDF = async function(filePath, title) {
        await ensureFirebase();
        if (!currentUser) {
            openSearchGateModal();
            return;
        }
        if (requiresEmailVerification(currentUser)) {
            showEmailVerificationPrompt();
            return;
        }
        return _origPreviewPDF(filePath, title);
    };

    // Share function
    window.shareDocument = function(filePath, title) {
        const currentUrl = window.location.origin + window.location.pathname;
        const shareUrl = `${(filePath)}`;
        
        shareLink.value = shareUrl;
        
        // Update social sharing links
        const whatsappShare = document.getElementById('whatsappShare');
        const telegramShare = document.getElementById('telegramShare');
        const emailShare = document.getElementById('emailShare');
        
        const shareText = `Check out this ${title} from DSMNRU Academic Archive`;
        
        whatsappShare.href = `https://wa.me/?text=${encodeURIComponent(shareText + ' ' + shareUrl)}`;
        telegramShare.href = `https://t.me/share/url?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(shareText)}`;
        emailShare.href = `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(shareText + '\n\n' + shareUrl)}`;
        
        shareModal.show();
    };

    // Newsletter subscription
    window.subscribeNewsletter = function(event) {
        event.preventDefault();
        const email = event.target.querySelector('input[type="email"]').value;
        
        // Here you would typically send the email to your backend
        alert(`Thank you for subscribing with email: ${email}. You'll receive updates about new uploads!`);
        event.target.reset();
    };

    // Handle direct PDF links from URL hash
    if (window.location.hash) {
        const pdfPath = decodeURIComponent(window.location.hash.substring(1));
        if (pdfPath.endsWith('.pdf')) {
            previewPDF(pdfPath, 'Shared Document');
        }
    }

    // Add loading states
    function showLoading(containerId) {
        document.getElementById(containerId).innerHTML = `
            <div class="loading loading-skeleton">
                <div class="skeleton-line skeleton-line-lg"></div>
                <div class="skeleton-line"></div>
                <div class="skeleton-line skeleton-line-sm"></div>
                <div class="skeleton-line skeleton-line-sm"></div>
            </div>
        `;
    }

    function isDirectPdfUrl(filePath) {
        const cleanUrl = filePath.split('#')[0].split('?')[0].toLowerCase();
        return cleanUrl.endsWith('.pdf');
    }

    function isMediaFireUrl(filePath) {
        try {
            return new URL(filePath).hostname.toLowerCase().includes('mediafire.com');
        } catch (error) {
            return /mediafire\.com/i.test(filePath);
        }
    }

    function getPreviewButtonMeta(filePath) {
        if (isDirectPdfUrl(filePath) && !isMediaFireUrl(filePath)) {
            return { label: 'Preview PDF', icon: 'fas fa-eye' };
        }

        return { label: 'Download', icon: 'fas fa-download' };
    }

    // Enhanced error handling
    function handleError(error, containerId, message) {
        console.error('Error:', error);
        document.getElementById(containerId).innerHTML = `
            <div class="empty-state">
                <i class="fas fa-exclamation-triangle"></i>
                <p>${message}</p>
                <button class="btn btn-outline-light mt-2" onclick="location.reload()">
                    <i class="fas fa-refresh"></i> Retry
                </button>
            </div>
        `;
    }

    // Keyboard shortcuts
    document.addEventListener('keydown', function(event) {
        // Ctrl+K or Cmd+K to focus search
        if ((event.ctrlKey || event.metaKey) && event.key === 'k') {
            event.preventDefault();
            document.getElementById('searchInput').focus();
        }
        
        // Escape to close modals
        if (event.key === 'Escape') {
            if (pdfModal._isShown) pdfModal.hide();
            if (shareModal._isShown) shareModal.hide();
        }
    });

    // Add smooth scrolling for better UX
    function smoothScrollToTop() {
        window.scrollTo({
            top: 0,
            behavior: 'smooth'
        });
    }

    // (Performance) The old global scroll listener only toggled a
    // #scrollToTop button that does not exist in any shipped page, and it ran
    // a getElementById on every non-passive scroll event — removed.
    // The old document-level analytics click handler is also removed: gtag is
    // never loaded and `.closest(...).querySelector('h5')` returned null on the
    // h3-based list cards, throwing a TypeError on every card click.

    // Tool Information Modal Handler
function showToolInfo(toolId) {
    const toolInfo = {
        'cgpa': {
            title: 'CGPA Calculator',
            description: 'A comprehensive tool to calculate your Semester Grade Point Average (SGPA) for a set of subjects. Use it to compute semester performance quickly.',
            features: [
                'Calculate SGPA from letter grades and credits',
                'Adjust subject count dynamically',
                'Quick credit +/- controls',
                'Results preview and last-calculation persistence'
            ],
            benefits: [
                'Quickly estimate semester performance',
                'Plan target grades for upcoming subjects',
                'Save and reuse values locally'
            ]
        },
        'attendance': {
            title: 'Attendance Tracker',
            description: 'Track daily attendance per subject and view monthly summaries. Mark Present/Absent for specific dates and monitor percent attendance for each subject.',
            features: [
                'Record attendance by date (Present / Absent)',
                'Monthly summary and percentage calculation',
                'Edit and delete subjects',
                'Local persistence using localStorage'
            ],
            benefits: [
                'Keep a reliable local record of attendance',
                'Identify subjects close to attendance warning thresholds',
                'Simple offline-first design'
            ]
        },
        'planner': {
            title: 'Study Planner',
            description: 'Create tasks with due dates and reminders. Track progress and completion to stay organized during the semester.',
            features: [
                'Add / edit / delete study tasks',
                'Mark tasks complete and track progress',
                'Optional reminders for upcoming due dates',
                'Lightweight local storage for quick start'
            ],
            benefits: [
                'Organize study sessions and assignments',
                'Track completion rate visually',
                'Receive simple reminders for priority tasks'
            ]
        }
    };

    const info = toolInfo[toolId];
    if (!info) return;

    // Create modal HTML
    const modalHTML = `
        <div class="modal fade tool-info-modal" id="toolInfoModal" tabindex="-1" aria-hidden="true">
            <div class="modal-dialog modal-lg">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">
                            <i class="fas fa-info-circle me-2"></i>${info.title}
                        </h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
                    </div>
                    <div class="modal-body">
                        <p class="mb-4">${info.description}</p>
                        
                        <div class="row">
                            <div class="col-md-6">
                                <h6><i class="fas fa-star text-warning me-2"></i>Key Features</h6>
                                <ul class="list-unstyled">
                                    ${info.features.map(feature => `<li><i class="fas fa-check text-success me-2"></i>${feature}</li>`).join('')}
                                </ul>
                            </div>
                            <div class="col-md-6">
                                <h6><i class="fas fa-lightbulb text-info me-2"></i>Benefits</h6>
                                <ul class="list-unstyled">
                                    ${info.benefits.map(benefit => `<li><i class="fas fa-arrow-right text-primary me-2"></i>${benefit}</li>`).join('')}
                                </ul>
                            </div>
                        </div>
                        
                        <div class="alert alert-info mt-3">
                            <i class="fas fa-info-circle me-2"></i>
                            <strong>Pro Tip:</strong> Use this tool regularly to stay on top of your academic tasks and attendance.
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
                        <button type="button" class="btn btn-primary" id="openToolBtn">
                            <i class="fas fa-play me-2"></i> Open Tool
                        </button>
                    </div>
                </div>
            </div>
        </div>
    `;

    // Remove existing modal if any
    const existingModal = document.getElementById('toolInfoModal');
    if (existingModal) {
        existingModal.remove();
    }

    // Add new modal to body
    document.body.insertAdjacentHTML('beforeend', modalHTML);

    // Show modal
    const modalEl = document.getElementById('toolInfoModal');
    const modal = new bootstrap.Modal(modalEl);
    modal.show();

    // Wire Open Tool button to trigger the corresponding tool
    const openButtonMap = { cgpa: 'openCgpaBtn', attendance: 'openAttendanceBtn', planner: 'openPlannerBtn' };
    const openToolBtn = document.getElementById('openToolBtn');
    if (openToolBtn) {
        openToolBtn.addEventListener('click', () => {
            modal.hide();
            const targetBtnId = openButtonMap[toolId];
            const targetBtn = document.getElementById(targetBtnId);
            if (targetBtn) {
                targetBtn.click();
                trackToolUsage(toolId, 'open_from_info');
            } else {
                // Fallback: if no button exists, just log
                console.warn('Open button for', toolId, 'not found');
            }
        });
    }
}

// Expose to global scope for inline onclick handlers
window.showToolInfo = showToolInfo;

// Enhanced analytics for tool usage (blocked unless explicit analytics consent is granted)
function trackToolUsage(toolName, action) {
    if (!hasOptionalConsent('analytics')) return;
    if (typeof gtag !== 'undefined') {
        gtag('event', 'tool_interaction', {
            'tool_name': toolName,
            'action': action,
            'page_location': window.location.href
        });
    }
}

    // Floating Dashboard Button Functionality
    const dashboardBtn = document.getElementById('dashboardBtn');

    if (dashboardBtn) {
        dashboardBtn.addEventListener('click', function() {
            window.location.href = 'admin.html';
        });
    }

    // Dashboard Settings Functionality
    function loadDashboardSettings() {
        // Load theme setting
        const savedTheme = localStorage.getItem('dashboardTheme') || 'auto';
        document.querySelector(`input[name="theme"][value="${savedTheme}"]`).checked = true;

        // Load layout setting
        const savedLayout = localStorage.getItem('dashboardLayout') || 'expanded';
        document.querySelector(`input[name="layout"][value="${savedLayout}"]`).checked = true;

        // Load quick access settings
        const quickPyq = localStorage.getItem('quickPyq') === 'true';
        const quickSyllabus = localStorage.getItem('quickSyllabus') === 'true';
        const quickSearch = localStorage.getItem('quickSearch') === 'true';
        const quickUpload = localStorage.getItem('quickUpload') === 'true';

        document.getElementById('quickPyq').checked = quickPyq;
        document.getElementById('quickSyllabus').checked = quickSyllabus;
        document.getElementById('quickSearch').checked = quickSearch;
        document.getElementById('quickUpload').checked = quickUpload;
    }

    function saveDashboardSettings() {
        // Save theme setting
        const selectedTheme = document.querySelector('input[name="theme"]:checked').value;
        localStorage.setItem('dashboardTheme', selectedTheme);
        applyTheme(selectedTheme);

        // Save layout setting
        const selectedLayout = document.querySelector('input[name="layout"]:checked').value;
        localStorage.setItem('dashboardLayout', selectedLayout);
        applyLayout(selectedLayout);

        // Save quick access settings
        const quickPyq = document.getElementById('quickPyq').checked;
        const quickSyllabus = document.getElementById('quickSyllabus').checked;
        const quickSearch = document.getElementById('quickSearch').checked;
        const quickUpload = document.getElementById('quickUpload').checked;

        localStorage.setItem('quickPyq', quickPyq);
        localStorage.setItem('quickSyllabus', quickSyllabus);
        localStorage.setItem('quickSearch', quickSearch);
        localStorage.setItem('quickUpload', quickUpload);

        applyQuickAccess({ quickPyq, quickSyllabus, quickSearch, quickUpload });

        // Show success message
        showSettingsSavedMessage();
    }

    function applyTheme(theme) {
        const body = document.body;
        body.classList.remove('theme-light', 'theme-dark', 'theme-auto');

        if (theme === 'light') {
            body.classList.add('theme-light');
        } else if (theme === 'dark') {
            body.classList.add('theme-dark');
        } else {
            body.classList.add('theme-auto');
            // Apply system preference
            if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
                body.classList.add('theme-dark');
            } else {
                body.classList.add('theme-light');
            }
        }
    }

    function applyLayout(layout) {
        const body = document.body;
        body.classList.remove('layout-compact', 'layout-expanded');
        body.classList.add(`layout-${layout}`);
    }

    function applyQuickAccess(settings) {
        // This could be extended to show/hide quick access elements
        // For now, we'll just store the preferences
        console.log('Quick access settings applied:', settings);
    }

    function showSettingsSavedMessage() {
        // Create and show a temporary success message
        const toast = document.createElement('div');
        toast.className = 'toast align-items-center text-white bg-success border-0 position-fixed';
        toast.style.cssText = 'top: 20px; right: 20px; z-index: 9999;';
        toast.innerHTML = `
            <div class="d-flex">
                <div class="toast-body">
                    <i class="fas fa-check-circle me-2"></i> Settings saved successfully!
                </div>
                <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>
            </div>
        `;

        document.body.appendChild(toast);
        const bsToast = new bootstrap.Toast(toast);
        bsToast.show();

        // Remove toast after it's hidden
        toast.addEventListener('hidden.bs.toast', () => {
            document.body.removeChild(toast);
        });
    }

    // Save Settings Button Event Listener
    const saveSettingsBtn = document.getElementById('saveDashboardSettings');
    if (saveSettingsBtn) {
        saveSettingsBtn.addEventListener('click', function() {
            saveDashboardSettings();
            dashboardModal.hide();
        });
    }

    // Apply saved settings on page load
    function applySavedSettings() {
        const savedTheme = localStorage.getItem('dashboardTheme') || 'auto';
        const savedLayout = localStorage.getItem('dashboardLayout') || 'expanded';

        applyTheme(savedTheme);
        applyLayout(savedLayout);
    }

    // Apply settings when DOM is loaded
    applySavedSettings();

    /* ----------------- CGPA Calculator Module ----------------- */
    const cgpaModalEl = document.getElementById('cgpaModal');
    const openCgpaBtn = document.getElementById('openCgpaBtn');
    if (openCgpaBtn && cgpaModalEl) {
        const cgpaModal = new bootstrap.Modal(cgpaModalEl);
        openCgpaBtn.addEventListener('click', ()=>{ cgpaModal.show(); renderCgpaSubjects(); });

        // Grade to points mapping (example 10-point scale)
        const gradeMap = { 'O':10, 'A+':9, 'A':8, 'B+':7, 'B':6, 'C':5, 'D':4, 'F':0 };

        const cgpaCountInput = document.getElementById('cgpaCount');
        const cgpaInc = document.getElementById('cgpaInc');
        const cgpaDec = document.getElementById('cgpaDec');
        const cgpaSubjects = document.getElementById('cgpaSubjects');
        const calculateCgpaBtn = document.getElementById('calculateCgpaBtn');
        const resetCgpaBtn = document.getElementById('resetCgpaBtn');
        const cgpaResults = document.getElementById('cgpaResults');

        function renderCgpaSubjects(){
            const count = Number(cgpaCountInput.value) || 1;
            cgpaSubjects.innerHTML = '';
            for(let i=1;i<=count;i++){
                const row = document.createElement('div');
                row.className = 'd-flex gap-2 align-items-center mb-2';
                row.innerHTML = `
                    <div style="flex:1">
                        <label class="form-label">Letter grade for subject ${i}</label>
                        <select class="form-control cgpa-grade" data-i="${i}">
                            <option value="O">O</option>
                            <option value="A+">A+</option>
                            <option value="A">A</option>
                            <option value="B+">B+</option>
                            <option value="B">B</option>
                            <option value="C">C</option>
                            <option value="D">D</option>
                            <option value="F">F</option>
                        </select>
                    </div>
                    <div style="width:120px">
                        <label class="form-label">Credits</label>
                        <div class="d-flex align-items-center">
                            <button class="btn btn-outline-light btn-sm credit-dec" type="button">-</button>
                            <input type="number" min="0" value="1" class="form-control form-control-sm mx-1 cgpa-credit" style="width:60px" />
                            <button class="btn btn-outline-light btn-sm credit-inc" type="button">+</button>
                        </div>
                    </div>
                `;
                cgpaSubjects.appendChild(row);
            }

            // wire credit +/- buttons
            cgpaSubjects.querySelectorAll('.credit-inc').forEach(btn=> btn.addEventListener('click', (e)=>{ const input = e.target.closest('div').querySelector('.cgpa-credit'); input.value = Number(input.value||0)+1; }));
            cgpaSubjects.querySelectorAll('.credit-dec').forEach(btn=> btn.addEventListener('click', (e)=>{ const input = e.target.closest('div').querySelector('.cgpa-credit'); input.value = Math.max(0, Number(input.value||0)-1); }));
        }

        cgpaInc.addEventListener('click', ()=>{ cgpaCountInput.value = Math.min(20, Number(cgpaCountInput.value||1)+1); renderCgpaSubjects(); });
        cgpaDec.addEventListener('click', ()=>{ cgpaCountInput.value = Math.max(1, Number(cgpaCountInput.value||1)-1); renderCgpaSubjects(); });
        cgpaCountInput.addEventListener('change', renderCgpaSubjects);

        function calculateCgpa(){
            const grades = Array.from(document.querySelectorAll('.cgpa-grade')).map(s=>s.value);
            const credits = Array.from(document.querySelectorAll('.cgpa-credit')).map(i=>Number(i.value||0));
            let totalPoints = 0, totalCredits = 0;
            for(let i=0;i<grades.length;i++){
                const g = grades[i];
                const c = credits[i]||0;
                const pts = (gradeMap[g]!==undefined)? gradeMap[g] : 0;
                totalPoints += pts * c;
                totalCredits += c;
            }
            const sgpa = totalCredits ? (totalPoints/totalCredits) : 0;
            cgpaResults.innerHTML = `
                <div class="card card__body">
                    <p><strong>Total Credits:</strong> ${totalCredits}</p>
                    <p><strong>Total Grade Points:</strong> ${totalPoints.toFixed(2)}</p>
                    <p><strong>SGPA / Semester GPA:</strong> ${sgpa.toFixed(2)}</p>
                </div>
            `;

            // Save to simple local history (last calculation)
            localStorage.setItem('dsmnruCgpaLast', JSON.stringify({ totalCredits, totalPoints, sgpa, timestamp: new Date().toISOString() }));
        }

        calculateCgpaBtn.addEventListener('click', calculateCgpa);
        resetCgpaBtn.addEventListener('click', ()=>{ cgpaCountInput.value = 1; renderCgpaSubjects(); cgpaResults.innerHTML = ''; });

        // initial render
        renderCgpaSubjects();
    }

    // Add event listeners for tool tracking
    // Track CGPA calculator clicks
    const cgpaButtons = document.querySelectorAll('a[href*="cgpa-calc.streamlit.app"]');
    cgpaButtons.forEach(button => {
        button.addEventListener('click', () => {
            trackToolUsage('CGPA Calculator', 'external_link_click');
        });
    });

    // Track tool info button clicks
    const infoButtons = document.querySelectorAll('.btn-tool-info');
    infoButtons.forEach(button => {
        button.addEventListener('click', (e) => {
            const toolName = e.target.closest('.tool-card').querySelector('.tool-title').textContent;
            trackToolUsage(toolName, 'info_modal_open');
        });
    });

    // Track suggestion clicks
    const suggestionButtons = document.querySelectorAll('a[href*="t.me/dsmnru_updates"]');
    suggestionButtons.forEach(button => {
        if (button.textContent.includes('Suggest Tool')) {
            button.addEventListener('click', () => {
                trackToolUsage('Tool Suggestion', 'telegram_click');
            });
        }
    });

});

// Global fallback toggle for chat widget (so inline onclick works)
function toggleChatWidget() {
    try {
        // Open the official chat panel in a new tab/window; fallback to same-tab if blocked
        const CHAT_URL = 'https://realtime-agent-cfje.onrender.com/';
        // Use noopener for security
        const newWin = window.open(CHAT_URL, '_blank', 'noopener');
        // Optionally store a metric that user opened the external chat
        try { localStorage.setItem('dsmnru_chat_last_open', Date.now().toString()); } catch (e) { /* ignore */ }
    } catch (err) {
        console.error('toggleChatWidget error:', err);
    }
}

/* ------------------ Study Planner (global) ------------------ */
(function(){
    const PLANNER_KEY = 'dsmnruStudyPlanner';
    let plannerTasks = [];

    function loadPlanner(){
        try{ plannerTasks = JSON.parse(localStorage.getItem(PLANNER_KEY)) || []; }catch(e){ plannerTasks = []; }
        updatePlannerSummary();
    }
    function savePlanner(){ localStorage.setItem(PLANNER_KEY, JSON.stringify(plannerTasks)); updatePlannerSummary(); }

    function updatePlannerSummary(){
        const total = plannerTasks.length;
        const completed = plannerTasks.filter(t=>t.completed).length;
        const countEl = document.getElementById('plannerCount');
        const compEl = document.getElementById('plannerCompleted');
        const fill = document.getElementById('plannerProgressFill');
        if(countEl) countEl.textContent = `${total} task${total!==1?'s':''}`;
        if(compEl) compEl.textContent = `${completed} completed`;
        if(fill) fill.style.width = total? `${Math.round((completed/total)*100)}%` : '0%';
    }

    function renderPlannerModal(){
        let modal = document.getElementById('plannerModal');
        if(!modal){
            modal = document.createElement('div'); modal.id='plannerModal'; modal.className='modal fade'; modal.tabIndex=-1;
            modal.innerHTML = `
            <div class="modal-dialog modal-lg modal-dialog-centered">
              <div class="modal-content planner-panel">
                <div class="modal-header">
                  <h5 class="modal-title">Study Planner</h5>
                  <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
                </div>
                <div class="modal-body">
                  <form id="plannerForm" class="mb-3 d-flex gap-2">
                    <input id="plannerTitle" class="form-control" placeholder="Task title (e.g. Read Chapters 1-3)" required />
                    <input id="plannerDue" type="datetime-local" class="form-control" />
                    <button class="btn btn-primary" type="submit">Add</button>
                  </form>
                  <ul id="plannerList" class="planner-list"></ul>
                </div>
                <div class="modal-footer">
                  <button class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
                  <button class="btn btn-outline-light" id="clearPlannerBtn">Clear All</button>
                </div>
              </div>
            </div>`;
            document.body.appendChild(modal);
            modal.bs = new bootstrap.Modal(modal);
            modal.querySelector('#plannerForm').addEventListener('submit', function(e){
                e.preventDefault();
                const title = document.getElementById('plannerTitle').value.trim();
                const due = document.getElementById('plannerDue').value || null;
                if(!title) return;
                plannerTasks.push({ id: Date.now(), title, due, completed:false }); savePlanner(); renderPlannerItems(); document.getElementById('plannerForm').reset(); scheduleReminders();
                // Only ask for notification permission once the user actually
                // creates a reminder (not during initial page load).
                if (due && 'Notification' in window && Notification.permission === 'default') { try { Notification.requestPermission().then(() => scheduleReminders()); } catch(e) { try { Notification.requestPermission(); } catch(_) {} } }
            });
            modal.querySelector('#clearPlannerBtn').addEventListener('click', function(){ if(confirm('Clear all tasks?')){ plannerTasks = []; savePlanner(); renderPlannerItems(); } });
        }
        renderPlannerItems(); modal.bs.show();
    }

    function renderPlannerItems(){
        const list = document.getElementById('plannerList'); if(!list) return;
        if(plannerTasks.length===0){ list.innerHTML = `<li class="empty-state"><p>No tasks yet. Add a task using the form above.</p></li>`; updatePlannerSummary(); return; }
        list.innerHTML = plannerTasks.map(task => `
            <li class="planner-item" data-id="${task.id}">
                <div class="left">
                    <input type="checkbox" class="planner-checkbox" ${task.completed? 'checked':''} />
                    <div>
                      <div class="planner-title">${escapeHtml(task.title)}</div>
                      <div class="meta">${task.due? ('Due: '+ formatDate(task.due)) : ''}</div>
                    </div>
                </div>
                <div class="planner-actions">
                    <button class="btn btn-sm btn-outline-light btn-edit">Edit</button>
                    <button class="btn btn-sm btn-outline-danger btn-delete">Delete</button>
                </div>
            </li>`).join('');
        list.querySelectorAll('.planner-item').forEach(li=>{
            const id = Number(li.getAttribute('data-id'));
            li.querySelector('.planner-checkbox').addEventListener('change', function(){ const task = plannerTasks.find(t=>t.id===id); if(!task) return; task.completed = this.checked; savePlanner(); renderPlannerItems(); });
            li.querySelector('.btn-delete').addEventListener('click', function(){ if(confirm('Delete task?')){ plannerTasks = plannerTasks.filter(t=>t.id!==id); savePlanner(); renderPlannerItems(); } });
            li.querySelector('.btn-edit').addEventListener('click', function(){ const task = plannerTasks.find(t=>t.id===id); if(!task) return; const newTitle = prompt('Edit task title', task.title); if(newTitle!==null){ task.title = newTitle.trim() || task.title; savePlanner(); renderPlannerItems(); } });
        });
        updatePlannerSummary();
    }

    function scheduleReminders(){ if(window._plannerTimeouts) window._plannerTimeouts.forEach(t=>clearTimeout(t)); window._plannerTimeouts = []; plannerTasks.forEach(task=>{ if(task.due && !task.completed){ const when = new Date(task.due).getTime(); const now = Date.now(); const delta = when - now; if(delta>0 && delta<1000*60*60*24*7){ const timeout = setTimeout(()=>{ if(window.Notification && Notification.permission==='granted'){ new Notification('Study Planner Reminder', { body: task.title }); } else { alert('Reminder: '+task.title); } }, delta); window._plannerTimeouts.push(timeout); } } }); }

    function formatDate(iso){ try{ const d = new Date(iso); return d.toLocaleString(); }catch(e){return iso} }
    function escapeHtml(s){ return String(s).replace(/[&<>"]+/g, c=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

    // wire open button. Notification permission is requested lazily — only
    // when the user actually creates a dated task that would notify — instead
    // of prompting every anonymous visitor on page load.
    document.addEventListener('DOMContentLoaded', function(){ const openPlannerBtn = document.getElementById('openPlannerBtn'); if(openPlannerBtn) openPlannerBtn.addEventListener('click', function(){ renderPlannerModal(); }); loadPlanner(); scheduleReminders(); });

})();

/* ------------------ Attendance Tracker (global) ------------------ */
(function(){
        const ATT_KEY = 'dsmnruAttendance';
        let attendance = []; // {id, subject, present, total}
        const WARNING_THRESHOLD = 75; // percent

        // Local HTML-escape helper (attendance module scope)
        function escapeHtml(s){ return String(s).replace(/[&<>"']/g, function(c){
            return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":"&#39;"}[c]);
        }); }

        function loadAttendance(){
                try{ attendance = JSON.parse(localStorage.getItem(ATT_KEY)) || []; }catch(e){ attendance = []; }
                updateAttendanceSummary();
        }
        function saveAttendance(){ localStorage.setItem(ATT_KEY, JSON.stringify(attendance)); updateAttendanceSummary(); }

        function updateAttendanceSummary(){
                const subs = attendance.length;
                const near = attendance.filter(s=> percentage(s) < WARNING_THRESHOLD && percentage(s) >= WARNING_THRESHOLD-5).length;
                const subjectsEl = document.getElementById('attendanceSubjects');
                const warnEl = document.getElementById('attendanceWarn');
                if(subjectsEl) subjectsEl.textContent = `${subs} subject${subs!==1?'s':''}`;
                if(warnEl) warnEl.textContent = `${near} near limit`;
        }

        function percentage(s){ if(!s || s.total===0) return 0; return Math.round((s.present / s.total)*100); }

        function renderAttendanceModal(){
                let modal = document.getElementById('attendanceModal');
                if(!modal){
                        modal = document.createElement('div'); modal.id='attendanceModal'; modal.className='modal fade'; modal.tabIndex=-1;
                        modal.innerHTML = `
                        <div class="modal-dialog modal-lg modal-dialog-centered">
                            <div class="modal-content planner-panel">
                                <div class="modal-header">
                                    <h5 class="modal-title">Attendance Tracker</h5>
                                    <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
                                </div>
                                <div class="modal-body">
                                    <form id="attendanceForm" class="mb-3 d-flex gap-2">
                                        <input id="attendanceSubject" class="form-control" placeholder="Subject name (e.g. Mathematics)" required />
                                        <button class="btn btn-primary" type="submit">Add Subject</button>
                                    </form>
                                    <div class="d-flex gap-2 mb-3">
                                        <label class="form-label mb-0">Mark date:</label>
                                        <input id="attendanceDate" type="date" class="form-control" />
                                        <label class="form-label mb-0">View month:</label>
                                        <input id="attendanceMonth" type="month" class="form-control" />
                                    </div>
                                    <ul id="attendanceList" class="attendance-list"></ul>
                                </div>
                                <div class="modal-footer">
                                    <button class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
                                    <button class="btn btn-outline-light" id="clearAttendanceBtn">Clear All</button>
                                </div>
                            </div>
                        </div>`;
                        document.body.appendChild(modal);
                        modal.bs = new bootstrap.Modal(modal);
                        // set default values for date/month inputs when modal created
                        const dateInput = modal.querySelector('#attendanceDate');
                        const monthInput = modal.querySelector('#attendanceMonth');
                        const today = new Date();
                        const yyyy = today.getFullYear();
                        const mm = String(today.getMonth()+1).padStart(2,'0');
                        dateInput.value = `${yyyy}-${mm}-${String(today.getDate()).padStart(2,'0')}`;
                        monthInput.value = `${yyyy}-${mm}`;

                        modal.querySelector('#attendanceForm').addEventListener('submit', function(e){
                            e.preventDefault();
                            const sub = document.getElementById('attendanceSubject').value.trim();
                            if(!sub) return;
                            // new structure uses records mapping date->'P'|'A'
                            attendance.push({ id: Date.now(), subject: sub, records: {} });
                            saveAttendance(); renderAttendanceItems(); this.reset();
                        });
                        modal.querySelector('#clearAttendanceBtn').addEventListener('click', function(){ if(confirm('Clear attendance data for all subjects?')){ attendance=[]; saveAttendance(); renderAttendanceItems(); } });
                        // when month or date changes, re-render list to show current month values
                        modal.querySelector('#attendanceMonth').addEventListener('input', renderAttendanceItems);
                        modal.querySelector('#attendanceDate').addEventListener('input', renderAttendanceItems);
                }
                renderAttendanceItems(); modal.bs.show();
        }

        function renderAttendanceItems(){
                const list = document.getElementById('attendanceList'); if(!list) return;
                if(attendance.length===0){ list.innerHTML = `<li class="empty-state"><p>No subjects yet. Add a subject to start tracking attendance.</p></li>`; updateAttendanceSummary(); return; }
                const monthInput = document.getElementById('attendanceMonth');
                const dateInput = document.getElementById('attendanceDate');
                const selectedMonth = monthInput && monthInput.value ? monthInput.value : (new Date()).toISOString().slice(0,7);
                const selectedDate = dateInput && dateInput.value ? dateInput.value : (new Date()).toISOString().slice(0,10);
                list.innerHTML = attendance.map(s=>{
                        // support legacy present/total if records missing
                        let pct = 0; let monthSummaryText = '';
                        if(s.records){
                            const keys = Object.keys(s.records).filter(k => k.startsWith(selectedMonth));
                            const total = keys.length;
                            const present = keys.filter(k => s.records[k]==='P').length;
                            pct = total? Math.round((present/total)*100) : 0;
                            monthSummaryText = total? `Present this month: ${present} / ${total} (${pct}%)` : 'No records this month';
                        } else if(typeof s.present === 'number'){
                            pct = percentage(s);
                            monthSummaryText = `Present: ${s.present} / ${s.total} (${pct}%)`;
                        }
                        // status for selected date
                        const statusForDate = (s.records && s.records[selectedDate]) ? s.records[selectedDate] : 'N/A';
                        return `
                        <li class="attendance-item" data-id="${s.id}">
                            <div>
                                <strong>${escapeHtml(s.subject)}</strong>
                                <div class="meta">${monthSummaryText}</div>
                                <div class="meta">Status on ${selectedDate}: ${statusForDate}</div>
                                <div class="attendance-progress"><div style="width:${pct}%"></div></div>
                            </div>
                            <div>
                                <button class="btn btn-sm btn-outline-light mark-present">Present</button>
                                <button class="btn btn-sm btn-outline-danger mark-absent">Absent</button>
                                <button class="btn btn-sm btn-outline-light btn-edit">Edit</button>
                                <button class="btn btn-sm btn-outline-danger btn-delete">Delete</button>
                            </div>
                        </li>`;
                }).join('');
                list.querySelectorAll('.attendance-item').forEach(li=>{
                        const id = Number(li.getAttribute('data-id'));
                        li.querySelector('.mark-present').addEventListener('click', ()=>{ const s = attendance.find(x=>x.id===id); const dateInput = document.getElementById('attendanceDate'); const d = dateInput && dateInput.value ? dateInput.value : (new Date()).toISOString().slice(0,10); if(!s.records) s.records = {}; s.records[d]='P'; saveAttendance(); renderAttendanceItems(); checkWarnings(s); });
                        li.querySelector('.mark-absent').addEventListener('click', ()=>{ const s = attendance.find(x=>x.id===id); const dateInput = document.getElementById('attendanceDate'); const d = dateInput && dateInput.value ? dateInput.value : (new Date()).toISOString().slice(0,10); if(!s.records) s.records = {}; s.records[d]='A'; saveAttendance(); renderAttendanceItems(); checkWarnings(s); });
                        li.querySelector('.btn-delete').addEventListener('click', ()=>{ if(confirm('Delete subject?')){ attendance = attendance.filter(x=>x.id!==id); saveAttendance(); renderAttendanceItems(); } });
                        li.querySelector('.btn-edit').addEventListener('click', ()=>{ const s = attendance.find(x=>x.id===id); const newName = prompt('Edit subject name', s.subject); if(newName!==null){ s.subject = newName.trim() || s.subject; saveAttendance(); renderAttendanceItems(); } });
                });
                updateAttendanceSummary();
        }

        function checkWarnings(s){ const pct = percentage(s); if(pct < WARNING_THRESHOLD){ if(pct < WARNING_THRESHOLD-10){ alert(`Warning: ${s.subject} attendance is low (${pct}%).`); } else { /* softer warning */ } } }

        // wire button
        document.addEventListener('DOMContentLoaded', function(){ const openBtn = document.getElementById('openAttendanceBtn'); if(openBtn) openBtn.addEventListener('click', ()=> renderAttendanceModal()); loadAttendance(); });

})();

/* ======================== FEEDBACK & TAKEDOWN MODULE (Broken Links, PYQ Requests & IT Rules 2021 Takedown) ======================== */

const TAKEDOWN_CATEGORIES = new Set([
    'copyright_takedown',
    'privacy_takedown',
    'prohibited_content',
    'grievance'
]);

function syncReportModalCategoryUI() {
    const categoryEl = document.getElementById('reportCategory');
    const type = categoryEl ? categoryEl.value : 'broken_link';
    const isTakedown = TAKEDOWN_CATEGORIES.has(type);

    const titleLabel = document.getElementById('reportBrokenLinkModalLabel');
    if (titleLabel) {
        titleLabel.innerHTML = isTakedown
            ? '<i class="fas fa-gavel me-2" aria-hidden="true"></i> Copyright / Privacy Takedown &amp; Grievance'
            : '<i class="fas fa-unlink me-2" aria-hidden="true"></i> Report Issue / Takedown Request';
    }

    const slaNotice = document.getElementById('reportTakedownSlaNotice');
    if (slaNotice) {
        slaNotice.style.display = isTakedown ? 'block' : 'none';
    }

    const complainantGroup = document.getElementById('reportComplainantGroup');
    if (complainantGroup) {
        complainantGroup.style.display = isTakedown ? 'block' : 'none';
    }

    const emailInput = document.getElementById('reportEmail');
    const emailLabel = document.getElementById('reportEmailLabel');
    if (emailInput) {
        emailInput.required = isTakedown;
    }
    if (emailLabel) {
        emailLabel.innerHTML = isTakedown
            ? 'Your Contact Email <span class="text-danger">*</span> (for 24h acknowledgement)'
            : 'Your Email (optional, for follow-up)';
    }

    const courseInput = document.getElementById('reportCourse');
    if (courseInput) {
        courseInput.required = !isTakedown;
    }
}

// Public: Report Broken Link / Takedown / Grievance modal (no login forced so
// rights holders and affected individuals can file IT Rules 2021 notices freely)
window.openReportBrokenLinkModal = function(title = '', course = '', category = 'broken_link') {
    const modalEl = document.getElementById('reportBrokenLinkModal');
    if (!modalEl) return;
    const categoryEl = document.getElementById('reportCategory');
    if (categoryEl && category) categoryEl.value = category;
    if (title && document.getElementById('reportTitle')) document.getElementById('reportTitle').value = title;
    if (course && document.getElementById('reportCourse')) document.getElementById('reportCourse').value = course;
    const urlEl = document.getElementById('reportPaperUrl');
    if (urlEl && !urlEl.value) urlEl.value = window.location.href;
    const emailEl = document.getElementById('reportEmail');
    if (emailEl && !emailEl.value && currentUser && currentUser.email) {
        emailEl.value = currentUser.email;
    }
    syncReportModalCategoryUI();
    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    modal.show();
};

window.openTakedownModal = function(title = '', course = '', category = 'copyright_takedown') {
    window.openReportBrokenLinkModal(title, course, category);
};

// Function to open Request PYQ modal
window.openRequestPyqModal = function() {
    if (currentUser && requiresEmailVerification(currentUser)) { showEmailVerificationPrompt(); return; }
    const modalEl = document.getElementById('requestPyqModal');
    if (!modalEl) return;
    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    modal.show();
};

async function submitPublicReportViaWorker(payload) {
    const headers = { 'Content-Type': 'application/json' };
    try {
        if (currentUser && typeof currentUser.getIdToken === 'function') {
            const token = await currentUser.getIdToken();
            if (token) headers['Authorization'] = `Bearer ${token}`;
        }
    } catch (_) { /* proceed unauthenticated */ }

    const response = await fetch(buildApiUrl('/report'), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const err = new Error(data.error || `Request failed (${response.status})`);
        err.status = response.status;
        throw err;
    }
    return data;
}

// Handle Report Broken Link / Takedown & Request PYQ form submissions
document.addEventListener('DOMContentLoaded', function() {
    const reportCategoryEl = document.getElementById('reportCategory');
    if (reportCategoryEl) {
        reportCategoryEl.addEventListener('change', syncReportModalCategoryUI);
        syncReportModalCategoryUI();
    }

    const reportForm = document.getElementById('reportBrokenLinkForm');
    if (reportForm) {
        reportForm.addEventListener('submit', async function(e) {
            e.preventDefault();
            
            const type = (document.getElementById('reportCategory') || {}).value || 'broken_link';
            const isTakedown = TAKEDOWN_CATEGORIES.has(type);
            const title = document.getElementById('reportTitle').value.trim();
            const course = document.getElementById('reportCourse').value.trim();
            const details = document.getElementById('reportDetails').value.trim();
            const email = document.getElementById('reportEmail').value.trim();
            const complainantName = ((document.getElementById('reportComplainantName') || {}).value || '').trim();
            const paperUrl = ((document.getElementById('reportPaperUrl') || {}).value || '').trim();
            const consentEl = document.getElementById('reportPrivacyConsent');

            if (consentEl && !consentEl.checked) {
                showFeedbackError('reportBrokenLinkError', 'Please check the privacy consent box before submitting.');
                consentEl.focus();
                return;
            }
            
            if (!title || (!isTakedown && !course) || !details) {
                showFeedbackError('reportBrokenLinkError', 'Please fill in all required fields.');
                return;
            }

            if (isTakedown && !email) {
                showFeedbackError('reportBrokenLinkError', 'Please enter a contact email so our Grievance Officer can send your 24-hour acknowledgement.');
                document.getElementById('reportEmail').focus();
                return;
            }
            
            const payload = {
                type: type,
                title: title,
                course: course || 'General',
                details: details,
                complainantName: complainantName || null,
                paperUrl: paperUrl || null,
                email: email || null,
                privacyConsent: true,
                consentVersion: '1.0'
            };

            try {
                let referenceId = '';
                try {
                    const res = await submitPublicReportViaWorker(payload);
                    referenceId = res.referenceId || '';
                } catch (workerErr) {
                    // Reject validation/rate-limit errors directly instead of falling back.
                    if (workerErr && (workerErr.status === 400 || workerErr.status === 429)) {
                        throw workerErr;
                    }
                    // Fallback to direct Firestore write for verified signed-in users.
                    if (currentUser && !requiresEmailVerification(currentUser)) {
                        await ensureFirestore();
                        const docRef = await db.collection('feedback').add({
                            ...payload,
                            priority: isTakedown ? 'high' : 'normal',
                            userId: currentUser.uid,
                            userEmail: currentUser.email,
                            consentTimestamp: new Date().toISOString(),
                            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
                            status: 'new'
                        });
                        if (docRef && docRef.id) {
                            referenceId = `GRV-${docRef.id.slice(0, 8).toUpperCase()}`;
                        }
                    } else {
                        throw new Error('Service temporarily unavailable. For urgent takedowns, email contact@dsmnrupyq.lovie.me directly.');
                    }
                }
                
                const successMsg = isTakedown
                    ? `Takedown / grievance request logged${referenceId ? ` (Ref: ${referenceId})` : ''}. We acknowledge within 24 hours, review urgent privacy/copyright notices within 24–72 hours, and resolve within 15 days.`
                    : `Thank you! Your report has been submitted${referenceId ? ` (Ref: ${referenceId})` : ''}. We'll look into this issue.`;
                showFeedbackSuccess('reportBrokenLinkSuccess', successMsg);
                announceStatus(successMsg);
                reportForm.reset();
                syncReportModalCategoryUI();
                setTimeout(() => {
                    const el = document.getElementById('reportBrokenLinkSuccess');
                    if (el) el.style.display = 'none';
                    const inst = bootstrap.Modal.getInstance(document.getElementById('reportBrokenLinkModal'));
                    if (inst) inst.hide();
                }, isTakedown ? 4500 : 2500);
            } catch (error) {
                console.error('Error submitting report:', error);
                showFeedbackError('reportBrokenLinkError', (error && error.message) || 'Failed to submit report. You may also email contact@dsmnrupyq.lovie.me.');
            }
        });
    }
    
    // Handle Request PYQ form submission
    const requestForm = document.getElementById('requestPyqForm');
    if (requestForm) {
        requestForm.addEventListener('submit', async function(e) {
            e.preventDefault();
            
            const course = document.getElementById('requestCourseField').value.trim();
            const subject = document.getElementById('requestSubject').value.trim();
            const semester = document.getElementById('requestSemester').value.trim();
            const session = document.getElementById('requestSession').value.trim();
            const email = document.getElementById('requestEmail2').value.trim();
            const consentEl = document.getElementById('requestPrivacyConsent');

            if (consentEl && !consentEl.checked) {
                showFeedbackError('requestPyqError', 'Please check the privacy consent box before submitting your request.');
                consentEl.focus();
                return;
            }
            
            if (!course || !subject || !semester) {
                showFeedbackError('requestPyqError', 'Please fill in all required fields.');
                return;
            }

            const payload = {
                type: 'pyq_request',
                course: course,
                subject: subject,
                semester: semester,
                session: session || null,
                email: email || null,
                privacyConsent: true,
                consentVersion: '1.0'
            };
            
            try {
                try {
                    await submitPublicReportViaWorker(payload);
                } catch (workerErr) {
                    if (workerErr && (workerErr.status === 400 || workerErr.status === 429)) {
                        throw workerErr;
                    }
                    if (currentUser && !requiresEmailVerification(currentUser)) {
                        await ensureFirestore();
                        await db.collection('feedback').add({
                            ...payload,
                            userId: currentUser.uid,
                            userEmail: currentUser.email,
                            consentTimestamp: new Date().toISOString(),
                            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
                            status: 'new'
                        });
                    } else {
                        throw new Error('Could not submit request right now. Please sign in or try again shortly.');
                    }
                }
                
                showFeedbackSuccess('requestPyqSuccess', 'Thank you! We\'ll try to find this PYQ for you.');
                announceStatus('Your PYQ request has been submitted.');
                requestForm.reset();
                setTimeout(() => {
                    const el = document.getElementById('requestPyqSuccess');
                    if (el) el.style.display = 'none';
                    const inst = bootstrap.Modal.getInstance(document.getElementById('requestPyqModal'));
                    if (inst) inst.hide();
                }, 2500);
            } catch (error) {
                console.error('Error submitting request:', error);
                showFeedbackError('requestPyqError', (error && error.message) || 'Failed to submit request. Please try again.');
            }
        });
    }
});

// Helper functions for feedback forms
function showFeedbackError(elementId, message) {
    const errorEl = document.getElementById(elementId);
    if (errorEl) {
        errorEl.textContent = message;
        errorEl.style.display = 'block';
        setTimeout(() => {
            errorEl.style.display = 'none';
        }, 5000);
    }
}

function showFeedbackSuccess(elementId, message) {
    const successEl = document.getElementById(elementId);
    if (successEl) {
        successEl.textContent = message;
        successEl.style.display = 'block';
    }
}


// Register only the public-shell worker. It does not cache authenticated
// Firebase data or live API responses (see sw.js).
if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
        navigator.serviceWorker.register('/sw.js').catch(function (error) {
            console.warn('Service worker registration failed:', error);
        });
    });
}

// Lazily warm the Firebase core SDK (auth) during idle time so a returning
// signed-in user's session is restored without putting the SDK on the
// anonymous first-load critical path.
_preloadFirebaseSoon();
