/**
 * DSMNRU PYQ — Global Timed Volunteer & Voluntary Support Popup + Theme Sync.
 *
 * Behavior:
 *  - Shows automatically after staying on the current page for 15 seconds
 *    (configurable via window.DSMNRU_SUPPORT_POPUP_CONFIG, default 15000ms).
 *  - Mandatory 10-second countdown (`Close in 10s` -> ... -> `Close ✕`) before
 *    the dialog can be dismissed via close button, backdrop click, Escape key,
 *    or the secondary "Volunteer & Upload PYQ" CTA.
 *  - Strictly in-memory dismissal (`let popupDismissedOnThisView = false`) —
 *    NEVER written to localStorage or sessionStorage — so it stays hidden while
 *    reading the current page and automatically re-triggers on page refresh or
 *    when navigating to another `/pyq/[slug]` paper or page (including SPA
 *    history route changes).
 *  - Zero Firebase, zero analytics SDKs, zero network requests.
 */
(function (global) {
    'use strict';

    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    const SYGIL_SUPPORT_URL = 'https://www.sygil.app/dsmnrupyq/support';
    const THEME_STORAGE_KEY = 'dsmnru_theme';

    // Default timing: 15000ms (15s) dwell trigger + mandatory 10-second close countdown.
    const DEFAULT_DELAY_MS = 15000;
    const DEFAULT_COUNTDOWN_SECONDS = 10;
    const DEFAULT_TICK_MS = 1000;

    // Strictly in-memory per-view dismissal flag (NEVER persisted to storage).
    let popupDismissedOnThisView = false;
    let isOpen = false;
    let remainingSeconds = DEFAULT_COUNTDOWN_SECONDS;
    let showTimerId = null;
    let countdownTimerId = null;
    let lastFocusedEl = null;
    let prevBodyOverflow = '';
    let overlayEl = null;
    let currentRouteKey = routeKeyOf(window.location.pathname);
    let historyPatched = false;
    let keydownAttached = false;

    function getConfig() {
        const custom = (global.DSMNRU_SUPPORT_POPUP_CONFIG && typeof global.DSMNRU_SUPPORT_POPUP_CONFIG === 'object')
            ? global.DSMNRU_SUPPORT_POPUP_CONFIG
            : {};
        const delayMs = Number.isFinite(Number(custom.delayMs)) && Number(custom.delayMs) >= 0
            ? Number(custom.delayMs)
            : DEFAULT_DELAY_MS;
        const countdownSeconds = Number.isFinite(Number(custom.countdownSeconds)) && Number(custom.countdownSeconds) >= 0
            ? Math.floor(Number(custom.countdownSeconds))
            : DEFAULT_COUNTDOWN_SECONDS;
        const tickMs = Number.isFinite(Number(custom.tickMs)) && Number(custom.tickMs) > 0
            ? Number(custom.tickMs)
            : DEFAULT_TICK_MS;
        return { delayMs, countdownSeconds, tickMs };
    }

    function routeKeyOf(pathname) {
        return String(pathname || '/').replace(/\/+$/, '') || '/';
    }

    function isAdminPath() {
        const p = String(window.location.pathname || '').toLowerCase();
        return p.endsWith('/admin.html') || p === '/admin';
    }

    function isLegacyToPrettyHydration(prevKey, nextKey) {
        return prevKey === '/paper.html' && nextKey.startsWith('/pyq/');
    }

    // ── Light / Dark Theme Parity Controller ──────────────────────────
    function readSavedTheme() {
        try {
            const direct = window.localStorage.getItem(THEME_STORAGE_KEY);
            if (direct === 'light' || direct === 'dark') return direct;
            const legacy = window.localStorage.getItem('userSettings');
            if (legacy) {
                const parsed = JSON.parse(legacy);
                if (parsed && (parsed.theme === 'light' || parsed.theme === 'dark')) {
                    return parsed.theme;
                }
            }
        } catch (e) {}
        return 'dark';
    }

    function applySiteTheme(theme, persist) {
        const mode = theme === 'light' ? 'light' : 'dark';
        const root = document.documentElement;
        const body = document.body;

        root.setAttribute('data-theme', mode);
        root.classList.remove('theme-light', 'theme-dark');
        root.classList.add('theme-' + mode);

        if (body) {
            body.classList.remove('theme-light', 'theme-dark', 'theme-auto');
            body.classList.add('theme-' + mode);
        }

        const themeMeta = document.querySelector('meta[name="theme-color"]');
        if (themeMeta) {
            themeMeta.setAttribute('content', mode === 'light' ? '#f1f5f9' : '#0f172a');
        }

        document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
            const isLight = mode === 'light';
            btn.setAttribute('aria-pressed', isLight ? 'true' : 'false');
            btn.setAttribute('aria-label', isLight ? 'Switch to dark theme' : 'Switch to light theme');
            btn.title = isLight ? 'Switch to dark theme' : 'Switch to light theme';
            const icon = btn.querySelector('i');
            if (icon) {
                icon.className = isLight ? 'fas fa-moon' : 'fas fa-sun';
            }
            const label = btn.querySelector('.theme-toggle-label');
            if (label) {
                label.textContent = isLight ? 'Dark' : 'Light';
            }
        });

        if (persist) {
            try {
                window.localStorage.setItem(THEME_STORAGE_KEY, mode);
            } catch (e) {}
        }
    }

    function initThemeControls() {
        applySiteTheme(readSavedTheme(), false);
        document.addEventListener('click', function (event) {
            const btn = event.target && event.target.closest ? event.target.closest('[data-theme-toggle]') : null;
            if (!btn) return;
            const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
            applySiteTheme(current === 'light' ? 'dark' : 'light', true);
        });
    }

    // ── Popup DOM Construction ────────────────────────────────────────
    function clearTimers() {
        if (showTimerId !== null) {
            clearTimeout(showTimerId);
            showTimerId = null;
        }
        if (countdownTimerId !== null) {
            clearInterval(countdownTimerId);
            countdownTimerId = null;
        }
    }

    function ensurePopupDom() {
        if (overlayEl && document.body.contains(overlayEl)) return overlayEl;
        const existing = document.getElementById('dsmnruSupportPopupOverlay');
        if (existing) {
            overlayEl = existing;
            return overlayEl;
        }

        const wrap = document.createElement('div');
        wrap.id = 'dsmnruSupportPopupOverlay';
        wrap.className = 'support-popup-overlay';
        wrap.hidden = true;
        wrap.setAttribute('aria-hidden', 'true');
        wrap.innerHTML =
            '<div id="dsmnruSupportPopupDialog" class="support-popup-dialog" role="dialog" aria-modal="true" aria-labelledby="dsmnruSupportPopupTitle" aria-describedby="dsmnruSupportPopupDesc" tabindex="-1">' +
                '<div class="support-popup-top">' +
                    '<span class="support-popup-kicker"><i class="fas fa-heart" aria-hidden="true"></i> Student-Run &bull; 100% Free</span>' +
                    '<button type="button" id="dsmnruSupportPopupClose" class="support-popup-close-btn" disabled aria-disabled="true" aria-label="Close button unlocks when countdown finishes">Close in 10s</button>' +
                '</div>' +
                '<div class="support-popup-progress-track" aria-hidden="true">' +
                    '<div id="dsmnruSupportPopupProgress" class="support-popup-progress-bar"></div>' +
                '</div>' +
                '<div class="support-popup-body">' +
                    '<div class="support-popup-icon" aria-hidden="true"><i class="fas fa-hands-helping"></i></div>' +
                    '<h2 id="dsmnruSupportPopupTitle" class="support-popup-title">Keep DSMNRU PYQ Free &amp; Growing</h2>' +
                    '<p id="dsmnruSupportPopupDesc" class="support-popup-desc">' +
                        'DSMNRU PYQ is a free, independent student-run archive with zero login walls. ' +
                        'You can help keep it running by <strong>voluntarily supporting domain &amp; server costs</strong>, ' +
                        'or by <strong>volunteering to upload missing PYQs</strong> (earn <strong>+10 points</strong> per approved paper).' +
                    '</p>' +
                    '<div class="support-popup-actions">' +
                        '<a id="dsmnruSupportPopupSygilBtn" class="support-popup-btn support-popup-btn-primary" href="' + SYGIL_SUPPORT_URL + '" target="_blank" rel="noopener noreferrer">' +
                            '<i class="fas fa-mug-hot" aria-hidden="true"></i> Support on Sygil <i class="fas fa-external-link-alt fa-xs" aria-hidden="true"></i>' +
                        '</a>' +
                        '<p class="support-popup-disclosure">100% voluntary contribution on external platform Sygil.</p>' +
                        '<button type="button" id="dsmnruSupportPopupVolunteerBtn" class="support-popup-btn support-popup-btn-secondary" disabled aria-disabled="true">' +
                            '<i class="fas fa-cloud-upload-alt" aria-hidden="true"></i> Volunteer &amp; Upload PYQ <span class="support-popup-btn-tag">+10 pts</span>' +
                        '</button>' +
                    '</div>' +
                    '<p id="dsmnruSupportPopupLockHint" class="support-popup-lock-hint">Popup can be dismissed once the 10-second countdown reaches 0.</p>' +
                    '<span id="dsmnruSupportPopupLive" class="visually-hidden" aria-live="polite" aria-atomic="true"></span>' +
                '</div>' +
            '</div>';

        // Backdrop click: strictly blocked while remainingSeconds > 0
        wrap.addEventListener('click', function (event) {
            if (event.target === wrap) {
                if (remainingSeconds > 0) return;
                closePopup();
            }
        });

        const closeBtn = wrap.querySelector('#dsmnruSupportPopupClose');
        closeBtn.addEventListener('click', function () {
            if (remainingSeconds > 0) return;
            closePopup();
        });

        const volunteerBtn = wrap.querySelector('#dsmnruSupportPopupVolunteerBtn');
        volunteerBtn.addEventListener('click', function () {
            // Secondary CTA also respects the mandatory countdown before dismissal.
            if (remainingSeconds > 0) return;
            closePopup();
            navigateToUploadSection();
        });

        document.body.appendChild(wrap);
        overlayEl = wrap;
        return overlayEl;
    }

    function navigateToUploadSection() {
        const localSection = document.getElementById('upload-section');
        const path = routeKeyOf(window.location.pathname);
        if (localSection && !path.startsWith('/pyq/') && path !== '/paper.html') {
            try {
                localSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
            } catch (e) {
                localSection.scrollIntoView();
            }
            const firstInput = localSection.querySelector('input, select, textarea, button');
            if (firstInput && typeof firstInput.focus === 'function') {
                setTimeout(function () {
                    try { firstInput.focus({ preventScroll: true }); } catch (e) {}
                }, 350);
            }
            return;
        }
        window.location.href = '/#upload-section';
    }

    function updateCountdownUI(totalSeconds) {
        if (!overlayEl) return;
        const closeBtn = overlayEl.querySelector('#dsmnruSupportPopupClose');
        const volunteerBtn = overlayEl.querySelector('#dsmnruSupportPopupVolunteerBtn');
        const progressEl = overlayEl.querySelector('#dsmnruSupportPopupProgress');
        const hintEl = overlayEl.querySelector('#dsmnruSupportPopupLockHint');
        const liveEl = overlayEl.querySelector('#dsmnruSupportPopupLive');

        const safeTotal = totalSeconds > 0 ? totalSeconds : 1;
        const elapsedPct = totalSeconds > 0
            ? Math.min(100, Math.max(0, ((safeTotal - remainingSeconds) / safeTotal) * 100))
            : 100;

        if (progressEl) {
            progressEl.style.width = elapsedPct + '%';
        }

        if (remainingSeconds > 0) {
            if (closeBtn) {
                closeBtn.disabled = true;
                closeBtn.setAttribute('aria-disabled', 'true');
                closeBtn.classList.remove('is-unlocked');
                closeBtn.textContent = 'Close in ' + remainingSeconds + 's';
                closeBtn.setAttribute('aria-label', 'Close available in ' + remainingSeconds + ' seconds');
            }
            if (volunteerBtn) {
                volunteerBtn.disabled = true;
                volunteerBtn.setAttribute('aria-disabled', 'true');
                volunteerBtn.classList.remove('is-unlocked');
            }
            if (hintEl) {
                hintEl.textContent = 'You can close this dialog or volunteer in ' + remainingSeconds + 's.';
            }
        } else {
            if (closeBtn) {
                closeBtn.disabled = false;
                closeBtn.setAttribute('aria-disabled', 'false');
                closeBtn.classList.add('is-unlocked');
                closeBtn.textContent = 'Close ✕';
                closeBtn.setAttribute('aria-label', 'Close popup');
            }
            if (volunteerBtn) {
                volunteerBtn.disabled = false;
                volunteerBtn.setAttribute('aria-disabled', 'false');
                volunteerBtn.classList.add('is-unlocked');
            }
            if (hintEl) {
                hintEl.textContent = 'Thank you for supporting open student notes.';
            }
            if (liveEl) {
                liveEl.textContent = 'Close button is now enabled.';
            }
        }
    }

    function getFocusableElements(container) {
        if (!container) return [];
        const selector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
        return Array.from(container.querySelectorAll(selector)).filter(function (el) {
            return !el.hidden && el.getAttribute('aria-hidden') !== 'true';
        });
    }

    function attachKeydownGuard() {
        if (keydownAttached) return;
        keydownAttached = true;
        // Capture phase ensures Escape cannot close underlying modals or bypass
        // the 10-second mandatory countdown.
        document.addEventListener('keydown', function (event) {
            if (!isOpen || !overlayEl) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (remainingSeconds <= 0) {
                    closePopup();
                }
                return;
            }
            if (event.key === 'Tab') {
                const dialog = overlayEl.querySelector('#dsmnruSupportPopupDialog');
                const focusables = getFocusableElements(dialog);
                if (!focusables.length) {
                    event.preventDefault();
                    if (dialog) dialog.focus();
                    return;
                }
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        }, true);
    }

    function openPopup(force) {
        if (isAdminPath()) return false;
        if (!force && (popupDismissedOnThisView || isOpen)) return false;

        clearTimers();
        const cfg = getConfig();
        const wrap = ensurePopupDom();
        attachKeydownGuard();

        lastFocusedEl = document.activeElement && typeof document.activeElement.focus === 'function'
            ? document.activeElement
            : null;
        prevBodyOverflow = document.body ? document.body.style.overflow : '';

        remainingSeconds = cfg.countdownSeconds;
        isOpen = true;
        wrap.hidden = false;
        wrap.setAttribute('aria-hidden', 'false');
        wrap.classList.add('is-open');
        if (document.body) {
            document.body.classList.add('support-popup-open');
            document.body.style.overflow = 'hidden';
        }

        updateCountdownUI(cfg.countdownSeconds);

        const liveEl = wrap.querySelector('#dsmnruSupportPopupLive');
        if (liveEl && remainingSeconds > 0) {
            liveEl.textContent = 'Support and volunteer dialog opened. Close unlocks in ' + remainingSeconds + ' seconds.';
        }

        const primaryBtn = wrap.querySelector('#dsmnruSupportPopupSygilBtn');
        const dialog = wrap.querySelector('#dsmnruSupportPopupDialog');
        try {
            if (primaryBtn && typeof primaryBtn.focus === 'function') {
                primaryBtn.focus();
            } else if (dialog && typeof dialog.focus === 'function') {
                dialog.focus();
            }
        } catch (e) {}

        if (remainingSeconds > 0) {
            countdownTimerId = setInterval(function () {
                remainingSeconds = Math.max(0, remainingSeconds - 1);
                updateCountdownUI(cfg.countdownSeconds);
                if (remainingSeconds <= 0) {
                    clearInterval(countdownTimerId);
                    countdownTimerId = null;
                }
            }, cfg.tickMs);
        }

        return true;
    }

    function closePopup(force) {
        if (!isOpen) return false;
        if (!force && remainingSeconds > 0) return false;

        clearTimers();
        isOpen = false;
        popupDismissedOnThisView = true;

        if (overlayEl) {
            overlayEl.classList.remove('is-open');
            overlayEl.hidden = true;
            overlayEl.setAttribute('aria-hidden', 'true');
        }
        if (document.body) {
            document.body.classList.remove('support-popup-open');
            document.body.style.overflow = prevBodyOverflow || '';
        }
        if (lastFocusedEl && typeof lastFocusedEl.focus === 'function' && document.contains(lastFocusedEl)) {
            try { lastFocusedEl.focus(); } catch (e) {}
        }
        lastFocusedEl = null;
        return true;
    }

    function schedulePopup() {
        if (isAdminPath() || popupDismissedOnThisView || isOpen) return;
        clearTimers();
        const cfg = getConfig();
        showTimerId = setTimeout(function () {
            showTimerId = null;
            openPopup(false);
        }, cfg.delayMs);
    }

    function resetForNavigation(nextPathname) {
        const nextKey = routeKeyOf(nextPathname !== undefined ? nextPathname : window.location.pathname);
        if (nextKey === currentRouteKey) return false;
        const prevKey = currentRouteKey;
        currentRouteKey = nextKey;

        // Ignore the initial /paper.html?id=... -> /pyq/<slug> canonical URL hydration
        // so the same paper visit doesn't cancel or double-trigger its popup.
        if (isLegacyToPrettyHydration(prevKey, nextKey)) {
            return false;
        }

        if (isOpen) {
            closePopup(true);
        } else {
            clearTimers();
        }
        // Reset strictly in-memory dismissal flag for the newly navigated view.
        popupDismissedOnThisView = false;
        schedulePopup();
        return true;
    }

    function patchHistoryForSpaNavigation() {
        if (historyPatched || !window.history) return;
        historyPatched = true;

        ['pushState', 'replaceState'].forEach(function (methodName) {
            const original = window.history[methodName];
            if (typeof original !== 'function') return;
            window.history[methodName] = function () {
                const ret = original.apply(this, arguments);
                try {
                    resetForNavigation(window.location.pathname);
                } catch (e) {}
                return ret;
            };
        });

        window.addEventListener('popstate', function () {
            resetForNavigation(window.location.pathname);
        });

        window.addEventListener('hashchange', function () {
            const hash = String(window.location.hash || '');
            // Re-trigger for hash-based SPA routes (e.g. #/pyq/...) without
            // interrupting normal same-page anchor scrolling (#upload-section).
            if (hash.startsWith('#/')) {
                resetForNavigation(window.location.pathname + hash);
            }
        });
    }

    function boot() {
        initThemeControls();
        if (isAdminPath()) return;
        patchHistoryForSpaNavigation();
        currentRouteKey = routeKeyOf(window.location.pathname);
        popupDismissedOnThisView = false;
        schedulePopup();
    }

    global.DSMNRUSupportPopup = {
        SYGIL_SUPPORT_URL: SYGIL_SUPPORT_URL,
        open: function (force) { return openPopup(Boolean(force)); },
        close: function (force) { return closePopup(Boolean(force)); },
        schedule: schedulePopup,
        resetForNavigation: resetForNavigation,
        applyTheme: applySiteTheme,
        getState: function () {
            return {
                isOpen: isOpen,
                popupDismissedOnThisView: popupDismissedOnThisView,
                remainingSeconds: remainingSeconds,
                routeKey: currentRouteKey
            };
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})(typeof window !== 'undefined' ? window : globalThis);
