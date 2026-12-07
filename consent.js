/**
 * DSMNRU PYQ — Lightweight DPDP Act Cookie & Storage Consent Manager.
 *
 * Strictly vanilla JS, zero dependencies, zero network/Firebase calls.
 * Persists user preference under localStorage key `dsmnru_consent_v1` with
 * an explicit `version` and ISO `timestamp`.
 *
 * Non-essential categories (`preferences`, `analytics`, `marketing`) ALWAYS
 * default to `false` (unchecked, opt-in only). All three banner actions
 * (Accept All, Reject Non-Essential, Manage Preferences) are styled with
 * equal visual prominence to avoid dark patterns.
 */
(function (global) {
    'use strict';

    var STORAGE_KEY = 'dsmnru_consent_v1';
    var CONSENT_VERSION = '1.0';
    var queuedCallbacks = [];
    var lastFocusedElement = null;
    var bannerEl = null;
    var modalEl = null;
    var liveRegionEl = null;

    function safeReadStorage() {
        try {
            var raw = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
            if (!raw) return null;
            var parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return null;
            if (parsed.version !== CONSENT_VERSION) return null;
            if (typeof parsed.timestamp !== 'string') return null;
            return {
                version: CONSENT_VERSION,
                timestamp: parsed.timestamp,
                essential: true,
                preferences: parsed.preferences === true,
                analytics: parsed.analytics === true,
                marketing: parsed.marketing === true
            };
        } catch (err) {
            return null;
        }
    }

    function safeWriteStorage(record) {
        try {
            if (global.localStorage) {
                global.localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
            }
            return true;
        } catch (err) {
            return false;
        }
    }

    function getConsent() {
        return safeReadStorage();
    }

    function hasConsent(category) {
        if (category === 'essential') return true;
        var current = safeReadStorage();
        if (!current) return false;
        return current[category] === true;
    }

    function announce(message) {
        if (typeof document === 'undefined') return;
        if (!liveRegionEl) {
            liveRegionEl = document.getElementById('dsmnruConsentLive');
            if (!liveRegionEl) {
                liveRegionEl = document.createElement('div');
                liveRegionEl.id = 'dsmnruConsentLive';
                liveRegionEl.className = 'visually-hidden';
                liveRegionEl.setAttribute('role', 'status');
                liveRegionEl.setAttribute('aria-live', 'polite');
                liveRegionEl.setAttribute('aria-atomic', 'true');
                document.body.appendChild(liveRegionEl);
            }
        }
        liveRegionEl.textContent = '';
        setTimeout(function () {
            if (liveRegionEl) liveRegionEl.textContent = message;
        }, 30);
    }

    /**
     * Activate any deferred `<script type="text/plain" data-consent-category="...">`
     * nodes only AFTER explicit opt-in consent is granted for their category.
     */
    function activateConsentedScripts(record) {
        if (typeof document === 'undefined' || !record) return;
        var blocked = document.querySelectorAll('script[type="text/plain"][data-consent-category]');
        for (var i = 0; i < blocked.length; i += 1) {
            var node = blocked[i];
            if (node.dataset.consentActivated === 'true') continue;
            var category = node.getAttribute('data-consent-category');
            if (category === 'essential' || record[category] === true) {
                var active = document.createElement('script');
                var src = node.getAttribute('data-src') || node.getAttribute('src');
                if (src) {
                    active.src = src;
                    active.async = true;
                } else {
                    active.textContent = node.textContent;
                }
                node.dataset.consentActivated = 'true';
                node.parentNode.insertBefore(active, node.nextSibling);
            }
        }
    }

    function flushCallbacks(record) {
        var remaining = [];
        for (var i = 0; i < queuedCallbacks.length; i += 1) {
            var item = queuedCallbacks[i];
            if (item.category === 'essential' || record[item.category] === true) {
                try { item.fn(record); } catch (err) { /* keep consent manager safe */ }
            } else {
                remaining.push(item);
            }
        }
        queuedCallbacks = remaining;
    }

    function setConsent(choices) {
        var record = {
            version: CONSENT_VERSION,
            timestamp: new Date().toISOString(),
            essential: true,
            preferences: Boolean(choices && choices.preferences === true),
            analytics: Boolean(choices && choices.analytics === true),
            marketing: Boolean(choices && choices.marketing === true)
        };
        safeWriteStorage(record);
        hideBanner();
        closePreferences(false);
        activateConsentedScripts(record);
        flushCallbacks(record);

        // If user withdrew Google Analytics consent while gtag was loaded, set GA disable flag.
        if (!record.analytics) {
            try { global['ga-disable-G-VL6V3T96YX'] = true; } catch (e) { /* ignore */ }
        } else {
            try { global['ga-disable-G-VL6V3T96YX'] = false; } catch (e) { /* ignore */ }
        }

        if (typeof document !== 'undefined') {
            try {
                document.dispatchEvent(new CustomEvent('dsmnru:consent-updated', { detail: record }));
            } catch (err) { /* ignore older environments */ }
        }
        return record;
    }

    function acceptAll() {
        var record = setConsent({ preferences: true, analytics: true, marketing: true });
        announce('All privacy and storage preferences saved: optional categories enabled.');
        return record;
    }

    function rejectNonEssential() {
        var record = setConsent({ preferences: false, analytics: false, marketing: false });
        announce('Privacy preferences saved: only essential storage is enabled.');
        return record;
    }

    function resetConsent() {
        try {
            if (global.localStorage) global.localStorage.removeItem(STORAGE_KEY);
        } catch (err) { /* ignore */ }
        showBanner();
    }

    function loadWhenConsented(category, fn) {
        if (typeof fn !== 'function') return;
        if (hasConsent(category)) {
            fn(getConsent() || { essential: true });
            return;
        }
        queuedCallbacks.push({ category: category, fn: fn });
    }

    // ── UI creation (banner + accessible preferences dialog) ──────────

    function ensureBanner() {
        if (bannerEl || typeof document === 'undefined') return bannerEl;
        bannerEl = document.createElement('section');
        bannerEl.id = 'dsmnruConsentBanner';
        bannerEl.className = 'consent-banner';
        bannerEl.setAttribute('role', 'region');
        bannerEl.setAttribute('aria-label', 'Privacy and cookie consent');
        bannerEl.innerHTML = [
            '<div class="consent-banner-inner">',
            '  <div class="consent-banner-copy">',
            '    <h2 class="consent-banner-title">Your Privacy &amp; Storage Choices</h2>',
            '    <p class="consent-banner-text">',
            '      DSMNRU PYQ uses essential browser storage for security, authentication, and fast offline caching. ',
            '      Non-essential analytics and optional tools are <strong>blocked by default</strong> until you opt in, ',
            '      in line with India&#39;s DPDP Act, 2023. You can change or withdraw consent anytime via ',
            '      <em>Privacy &amp; Cookie Settings</em> in the footer. ',
            '      <a href="/privacy.html" class="consent-policy-link">Read Privacy Policy</a>.',
            '    </p>',
            '  </div>',
            '  <div class="consent-banner-actions" role="group" aria-label="Consent actions">',
            '    <button type="button" id="consentAcceptAllBtn" class="consent-btn consent-btn-equal">Accept All</button>',
            '    <button type="button" id="consentRejectBtn" class="consent-btn consent-btn-equal">Reject Non-Essential</button>',
            '    <button type="button" id="consentManageBtn" class="consent-btn consent-btn-equal">Manage Preferences</button>',
            '  </div>',
            '</div>'
        ].join('');

        document.body.appendChild(bannerEl);

        bannerEl.querySelector('#consentAcceptAllBtn').addEventListener('click', acceptAll);
        bannerEl.querySelector('#consentRejectBtn').addEventListener('click', rejectNonEssential);
        bannerEl.querySelector('#consentManageBtn').addEventListener('click', openPreferences);
        return bannerEl;
    }

    function ensureModal() {
        if (modalEl || typeof document === 'undefined') return modalEl;
        modalEl = document.createElement('div');
        modalEl.id = 'dsmnruConsentModal';
        modalEl.className = 'consent-modal-backdrop';
        modalEl.setAttribute('hidden', '');
        modalEl.innerHTML = [
            '<div class="consent-modal" role="dialog" aria-modal="true" aria-labelledby="consentModalTitle" aria-describedby="consentModalDesc">',
            '  <div class="consent-modal-header">',
            '    <h2 id="consentModalTitle" class="consent-modal-title">Privacy &amp; Cookie Settings</h2>',
            '    <button type="button" id="consentModalCloseBtn" class="consent-modal-close" aria-label="Close privacy settings">&times;</button>',
            '  </div>',
            '  <div class="consent-modal-body">',
            '    <p id="consentModalDesc" class="consent-modal-desc">',
            '      Choose which storage and data-processing categories you allow. Optional boxes are unchecked by default. ',
            '      See our <a href="/privacy.html" class="consent-policy-link">Privacy Policy</a> for details under the DPDP Act, 2023.',
            '    </p>',
            '    <div class="consent-category">',
            '      <div class="consent-category-head">',
            '        <label for="consentToggleEssential" class="consent-category-label">',
            '          <input type="checkbox" id="consentToggleEssential" class="consent-checkbox" checked disabled aria-describedby="consentEssentialDesc">',
            '          <span>Strictly Necessary (Essential)</span>',
            '        </label>',
            '        <span class="consent-badge-required">Always Active</span>',
            '      </div>',
            '      <p id="consentEssentialDesc" class="consent-category-desc">Required for core site functionality: storing your consent choice, security/rate-limit state, Firebase sign-in sessions, and offline shell caching.</p>',
            '    </div>',
            '    <div class="consent-category">',
            '      <div class="consent-category-head">',
            '        <label for="consentTogglePreferences" class="consent-category-label">',
            '          <input type="checkbox" id="consentTogglePreferences" class="consent-checkbox" aria-describedby="consentPreferencesDesc">',
            '          <span>Functional &amp; Preferences Storage</span>',
            '        </label>',
            '      </div>',
            '      <p id="consentPreferencesDesc" class="consent-category-desc">Saves optional local preferences such as dashboard theme, layout, attendance tracker, and study planner notes in your browser.</p>',
            '    </div>',
            '    <div class="consent-category">',
            '      <div class="consent-category-head">',
            '        <label for="consentToggleAnalytics" class="consent-category-label">',
            '          <input type="checkbox" id="consentToggleAnalytics" class="consent-checkbox" aria-describedby="consentAnalyticsDesc">',
            '          <span>Analytics &amp; Usage Measurement</span>',
            '        </label>',
            '      </div>',
            '      <p id="consentAnalyticsDesc" class="consent-category-desc">Currently no third-party analytics SDK runs on the web app. If optional aggregate analytics are enabled, they stay blocked unless you opt in here.</p>',
            '    </div>',
            '    <div class="consent-category">',
            '      <div class="consent-category-head">',
            '        <label for="consentToggleMarketing" class="consent-category-label">',
            '          <input type="checkbox" id="consentToggleMarketing" class="consent-checkbox" aria-describedby="consentMarketingDesc">',
            '          <span>Optional Updates &amp; Mailing List Sync</span>',
            '        </label>',
            '      </div>',
            '      <p id="consentMarketingDesc" class="consent-category-desc">Allows syncing your account email to our optional student update list when signing up. Leave unchecked to receive only strictly transactional account/submission emails.</p>',
            '    </div>',
            '    <p id="consentStatusMeta" class="consent-status-meta"></p>',
            '  </div>',
            '  <div class="consent-modal-footer">',
            '    <button type="button" id="consentModalRejectBtn" class="consent-btn consent-btn-equal">Reject Non-Essential</button>',
            '    <button type="button" id="consentModalSaveBtn" class="consent-btn consent-btn-equal">Save Preferences</button>',
            '    <button type="button" id="consentModalAcceptBtn" class="consent-btn consent-btn-equal">Accept All</button>',
            '  </div>',
            '</div>'
        ].join('');

        document.body.appendChild(modalEl);

        modalEl.querySelector('#consentModalCloseBtn').addEventListener('click', function () {
            closePreferences(true);
        });
        modalEl.addEventListener('click', function (event) {
            if (event.target === modalEl) closePreferences(true);
        });
        modalEl.querySelector('#consentModalRejectBtn').addEventListener('click', rejectNonEssential);
        modalEl.querySelector('#consentModalAcceptBtn').addEventListener('click', acceptAll);
        modalEl.querySelector('#consentModalSaveBtn').addEventListener('click', function () {
            var prefs = modalEl.querySelector('#consentTogglePreferences').checked;
            var analytics = modalEl.querySelector('#consentToggleAnalytics').checked;
            var marketing = modalEl.querySelector('#consentToggleMarketing').checked;
            setConsent({ preferences: prefs, analytics: analytics, marketing: marketing });
            announce('Your custom privacy and storage preferences have been saved.');
        });
        modalEl.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                event.preventDefault();
                closePreferences(true);
                return;
            }
            if (event.key === 'Tab') {
                var focusables = modalEl.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])');
                if (!focusables.length) return;
                var first = focusables[0];
                var last = focusables[focusables.length - 1];
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        });

        return modalEl;
    }

    function showBanner() {
        var el = ensureBanner();
        if (el) el.removeAttribute('hidden');
    }

    function hideBanner() {
        if (bannerEl) bannerEl.setAttribute('hidden', '');
    }

    function openPreferences() {
        if (typeof document === 'undefined') return;
        lastFocusedElement = document.activeElement;
        var el = ensureModal();
        var saved = safeReadStorage();

        // Never pre-tick optional checkboxes when no explicit consent exists.
        el.querySelector('#consentTogglePreferences').checked = Boolean(saved && saved.preferences === true);
        el.querySelector('#consentToggleAnalytics').checked = Boolean(saved && saved.analytics === true);
        el.querySelector('#consentToggleMarketing').checked = Boolean(saved && saved.marketing === true);

        var metaEl = el.querySelector('#consentStatusMeta');
        if (metaEl) {
            if (saved && saved.timestamp) {
                metaEl.textContent = 'Last saved: ' + new Date(saved.timestamp).toLocaleString() + ' (Policy v' + saved.version + ')';
            } else {
                metaEl.textContent = 'No preference saved yet — all non-essential categories are currently blocked.';
            }
        }

        el.removeAttribute('hidden');
        var closeBtn = el.querySelector('#consentModalCloseBtn');
        if (closeBtn) closeBtn.focus();
    }

    function closePreferences(restoreFocus) {
        if (!modalEl) return;
        modalEl.setAttribute('hidden', '');
        if (restoreFocus && lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
            try { lastFocusedElement.focus(); } catch (err) { /* ignore */ }
        }
    }

    function init() {
        if (typeof document === 'undefined') return;
        var existing = safeReadStorage();

        // Keep Google Analytics disabled unless explicitly consented.
        try {
            global['ga-disable-G-VL6V3T96YX'] = !(existing && existing.analytics === true);
        } catch (err) { /* ignore */ }

        if (existing) {
            activateConsentedScripts(existing);
            flushCallbacks(existing);
        } else {
            showBanner();
        }

        // Delegated listener for footer "Privacy & Cookie Settings" links/buttons
        document.addEventListener('click', function (event) {
            var trigger = event.target && event.target.closest ? event.target.closest('[data-open-consent]') : null;
            if (trigger) {
                event.preventDefault();
                openPreferences();
            }
        });

        // Support deep-linking from static legal pages (/?privacy-settings=1)
        try {
            if (global.location && typeof URLSearchParams === 'function') {
                var params = new URLSearchParams(global.location.search || '');
                if (params.get('privacy-settings') === '1') {
                    openPreferences();
                    if (global.history && typeof global.history.replaceState === 'function') {
                        params.delete('privacy-settings');
                        var cleanQuery = params.toString();
                        var cleanUrl = global.location.pathname + (cleanQuery ? '?' + cleanQuery : '') + (global.location.hash || '');
                        global.history.replaceState(null, '', cleanUrl);
                    }
                }
            }
        } catch (err) { /* ignore */ }
    }

    global.DSMNRUConsent = {
        STORAGE_KEY: STORAGE_KEY,
        CONSENT_VERSION: CONSENT_VERSION,
        getConsent: getConsent,
        hasConsent: hasConsent,
        setConsent: setConsent,
        acceptAll: acceptAll,
        rejectNonEssential: rejectNonEssential,
        resetConsent: resetConsent,
        openPreferences: openPreferences,
        closePreferences: closePreferences,
        showBanner: showBanner,
        hideBanner: hideBanner,
        loadWhenConsented: loadWhenConsented
    };
    global.openConsentPreferences = openPreferences;

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', init);
        } else {
            init();
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
