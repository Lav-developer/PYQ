// Public-shell service worker.
// v11 — document types and bulk-import indexing; refresh cached JS.
// v10 — ships the rendering/Firebase performance work (chunked PYQ render,
//       lazy Firebase, mobile blur removal). Version bump is required because
//       same-origin JS/CSS are served cache-first below: without it, repeat
//       visitors would keep the previous (v9) script.js/styles.css until a
//       hard refresh. skipWaiting()/clients.claim()/old-cache cleanup below
//       make the new version take effect on a normal refresh.
// User data and live archive API responses are deliberately never cached.
// v12 — DPDP consent manager, compliance updates, security headers & WCAG styles.
// v13 — fix email-verification auth trap (Use different email) & unlock free PYQ browsing.
// v14 — automated contributor registration on approval & `Name {Course}` display formatting.
// v15 — /pyq/[slug] full UI/compliance parity, Light/Dark theme toggle & global timed support/volunteer popup.
// v16 — Cloudflare edge caching + KV cacheTtl + 15-min frontend SWR localStorage cache & 250ms client-side search.
// v17 — SHA-256 duplicate PDF detection (`pyqs:hashes`), lazy pdf-lib watermarking (`pdf-utils.js`) & 6h edge-cached sitemap.
// v18 — Fix profile dropdown stacking above page-nav & guarantee contributor `Name {Course}` (`course` + `displayName`) cache & rendering.
// v19 — Raise desktop .header-top (1100) / .profile-dropdown (1200) above .page-nav & .homepage-search-panel (10), and set support popup trigger delay to 15s (15000ms).
const CACHE_NAME = 'dsmnru-archive-v19';
const APP_SHELL = [
  '/', '/contributors.html', '/links.html', '/styles.css', '/consent.js',
  '/points.js', '/document-types.js', '/pdf-utils.js', '/support-popup.js', '/manifest.json',
  '/img/icon-192.png', '/img/icon-512.png', '/img/icon-maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names.filter(name => name !== CACHE_NAME).map(name => caches.delete(name)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // Firestore/Worker requests may be authenticated or change frequently.
  if (url.pathname.startsWith('/api/') || url.hostname.endsWith('firebaseio.com') || url.hostname.endsWith('googleapis.com')) return;

  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => caches.match(event.request).then(hit => hit || caches.match('/'))));
    return;
  }

  // Cache only same-origin static assets after a successful network response.
  // Cache only same-origin static assets after a successful network response.
if (url.origin === self.location.origin && /\.(?:css|js|png|svg|woff2?)$/i.test(url.pathname)) {
  event.respondWith(
    caches.match(event.request).then(hit => {
      if (hit) return hit;

      return fetch(event.request).then(response => {
        if (response.ok) {
          const responseToCache = response.clone();

          event.waitUntil(
            caches.open(CACHE_NAME).then(cache =>
              cache.put(event.request, responseToCache)
            )
          );
        }

        return response;
      });
    })
  );
}
});
