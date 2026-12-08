/**
 * DSMNRU PYQ — Contribution Points (shared helpers).
 *
 * Loaded by the public pages (index.html / contributors.html / tools.html via
 * script.js) AND by admin.html (admin.js) so that the email normalization and
 * the reward constants are defined in exactly ONE place. Never duplicate this
 * logic in a page script: a reward identity must resolve to the same account
 * no matter which page created it.
 *
 * Rules:
 *  - Email is the reward identity (uploaders do not need an account).
 *  - Normalization = trim + lowercase, nothing else.
 *    "Rahul@gmail.com", "rahul@gmail.com", " RAHUL@GMAIL.COM " → "rahul@gmail.com"
 *  - The reward account document id is derived deterministically from the
 *    normalized email (Firestore ids cannot contain "/").
 *  - A PYQ contribution reward is always 10 points and is always written to
 *    the `point_transactions` ledger with the submission id as its key, which
 *    makes a second reward for the same submission impossible.
 *
 * This file contains no secrets and no network calls.
 */
(function (global) {
    'use strict';

    // Points awarded for ONE approved PYQ contribution. Never read from the client.
    const PYQ_UPLOAD_REWARD_POINTS = 10;
    const PYQ_UPLOAD_REWARD_TYPE = 'PYQ_UPLOAD_REWARD';

    const SUBMISSION_STATUS = {
        PENDING: 'pending',
        APPROVED: 'approved',
        REJECTED: 'rejected'
    };

    /**
     * Normalize a reward email: trim surrounding whitespace + lowercase.
     * Returns '' for anything that is not a string-like value.
     */
    function normalizeRewardEmail(raw) {
        if (raw === null || raw === undefined) return '';
        return String(raw).trim().toLowerCase();
    }

    /**
     * Basic shape check for a reward email (no verification performed).
     */
    function isValidRewardEmail(raw) {
        const email = normalizeRewardEmail(raw);
        if (!email || email.length > 160) return false;
        return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email);
    }

    /**
     * Deterministic, filesystem-safe Firestore document id for a reward email.
     * "rahul@gmail.com" → "rahul_gmail_com"
     */
    function rewardAccountKey(raw) {
        const email = normalizeRewardEmail(raw);
        if (!email) return '';
        return email.replace(/[^a-z0-9]/g, '_');
    }

    /**
     * Normalize a stored submission status. Anything unknown/missing counts as
     * pending (legacy documents written before the points feature).
     */
    function submissionStatus(raw) {
        const status = normalizeRewardEmail(raw);
        if (status === SUBMISSION_STATUS.APPROVED || status === SUBMISSION_STATUS.REJECTED) {
            return status;
        }
        return SUBMISSION_STATUS.PENDING;
    }

    /**
     * The email a submission's points belong to. Accepts both the legacy
     * `studentEmail` field and the `email` alias.
     */
    function submissionEmail(submission) {
        if (!submission) return '';
        return normalizeRewardEmail(submission.studentEmail || submission.email);
    }

    // Plain-language DPDP Act purpose disclosure for reward identity collection.
    const REWARD_CONSENT_PURPOSE =
        'Your name and email are collected solely to moderate your submission, send approval/rejection status updates, and credit +10 contributor points upon approval.';

    /**
     * Mask a reward email for safe display/logging so raw personal emails are
     * never inadvertently rendered on public surfaces.
     * "rahul@gmail.com" → "r***@gmail.com"
     */
    function maskRewardEmail(raw) {
        const email = normalizeRewardEmail(raw);
        const at = email.indexOf('@');
        if (at <= 0) return '';
        return email.slice(0, 1) + '***' + email.slice(at);
    }

    /**
     * Sanitize an optional course label (e.g. "B.Tech", "B.A.").
     * Strips stray curly braces, rejects email-like text, returns '' when empty.
     */
    function sanitizeContributorCourse(raw) {
        if (raw === null || raw === undefined) return '';
        const cleaned = String(raw).replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleaned) return '';
        if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(cleaned)) return '';
        return cleaned.slice(0, 60);
    }

    /**
     * Extract a normalized base name + optional course from a contributor record
     * (handles legacy entries saved directly as "Name {Course}" without double-wrapping).
     */
    function parseContributorIdentity(rawName, rawCourse) {
        let baseRaw = String(rawName == null ? '' : rawName).replace(/\s+/g, ' ').trim();
        let embeddedCourse = '';

        const match = baseRaw.match(/^(.*?)\s*\{([^}]*)\}\s*$/);
        if (match) {
            const candidateName = match[1].trim();
            const candidateCourse = match[2].trim();
            if (candidateName) {
                baseRaw = candidateName;
                embeddedCourse = candidateCourse;
            }
        }

        if (baseRaw && /[^\s@]+@[^\s@]+\.[^\s@]+/.test(baseRaw)) {
            baseRaw = baseRaw.split('@')[0].trim() || 'Student Contributor';
        }

        const safeName = baseRaw || 'Student Contributor';
        const safeCourse = sanitizeContributorCourse(rawCourse) || sanitizeContributorCourse(embeddedCourse);
        const formattedName = safeCourse ? (safeName + ' {' + safeCourse + '}') : safeName;

        return {
            name: safeName,
            course: safeCourse,
            formattedName: formattedName
        };
    }

    /**
     * Format contributor display label as `Name {Course}`, or cleanly as `Name`
     * when no course is present (never empty `{}` braces).
     */
    function formatContributorName(rawName, rawCourse) {
        return parseContributorIdentity(rawName, rawCourse).formattedName;
    }

    /**
     * Derive up to 4 uppercase initials from a contributor's base name.
     */
    function contributorInitials(rawName) {
        const parsed = parseContributorIdentity(rawName, '');
        const initials = parsed.name
            .split(/\s+/)
            .filter(Boolean)
            .map(function (part) { return (part.replace(/[^a-zA-Z0-9]/g, '')[0] || ''); })
            .filter(Boolean)
            .join('')
            .toUpperCase()
            .slice(0, 4);
        return initials || 'SC';
    }

    /**
     * Extract a real course from a pending submission record.
     * Uses `submission.course` first; falls back to `submission.studentCourse`
     * only when it is not empty and not the auto-filled "General" placeholder.
     */
    function extractSubmissionCourse(submission) {
        if (!submission || typeof submission !== 'object') return '';
        const direct = sanitizeContributorCourse(submission.course);
        if (direct) return direct;
        const fallback = sanitizeContributorCourse(submission.studentCourse);
        if (fallback && fallback.toLowerCase() !== 'general') return fallback;
        return '';
    }

    /**
     * Produce a strictly public contributor view (display name, course,
     * displayName, formattedName, avatar, role, points, contributions).
     * Never returns raw email addresses, phone numbers, or account UIDs.
     */
    function toPublicContributor(record) {
        if (!record || typeof record !== 'object') return null;
        const fallbackStudentCourse = typeof record.studentCourse === 'string'
            && !/^general$/i.test(record.studentCourse.trim())
            ? record.studentCourse
            : '';
        const rawCourse = record.course || record.branch || record.department || fallbackStudentCourse || '';
        const parsed = parseContributorIdentity(
            record.name || record.displayName || '',
            rawCourse
        );
        const displayName = parsed.course ? (parsed.name + ' {' + parsed.course + '}') : parsed.name;
        const pts = Number(record.points);
        const safePoints = Number.isFinite(pts) && pts >= 0 ? Math.floor(pts) : 0;
        const rawContribs = record.contributions !== undefined ? record.contributions : record.approvedCount;
        const parsedContribs = Number(rawContribs);
        const safeContribs = Number.isFinite(parsedContribs) && parsedContribs >= 0 ? Math.floor(parsedContribs) : 0;
        const rawAvatar = typeof record.avatar === 'string' ? record.avatar.trim().slice(0, 4) : '';
        return {
            id: record.id ? String(record.id) : '',
            name: parsed.name,
            course: parsed.course,
            displayName: displayName,
            formattedName: displayName,
            avatar: rawAvatar || contributorInitials(parsed.name),
            role: typeof record.role === 'string' ? record.role : '',
            points: safePoints,
            contributions: safeContribs
        };
    }

    // ── Shared localStorage Stale-While-Revalidate Cache (15-min TTL) ──
    const CACHE_TTL_MS = 15 * 60 * 1000;
    const CACHE_KEYS = {
        PYQS: 'dsmnru_cache_pyqs_v1',
        CONTRIBUTORS: 'dsmnru_cache_contributors_v1',
        HOMEPAGE: 'dsmnru_cache_homepage_v1'
    };

    function getStorage() {
        try {
            if (typeof window !== 'undefined' && window.localStorage) {
                return window.localStorage;
            }
        } catch (e) {}
        return null;
    }

    function readLocalCache(key, ttlMs) {
        const storage = getStorage();
        if (!storage || !key) return null;
        const effectiveTtl = (typeof ttlMs === 'number' && ttlMs > 0) ? ttlMs : CACHE_TTL_MS;
        try {
            const raw = storage.getItem(String(key));
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || !('data' in parsed)) return null;
            const cachedAt = Number(parsed.cachedAt) || 0;
            const ageMs = Math.max(0, Date.now() - cachedAt);
            return {
                data: parsed.data,
                cachedAt: cachedAt,
                ageMs: ageMs,
                fresh: cachedAt > 0 && ageMs < effectiveTtl
            };
        } catch (e) {
            return null;
        }
    }

    function writeLocalCache(key, data) {
        const storage = getStorage();
        if (!storage || !key) return false;
        try {
            const payload = JSON.stringify({ data: data, cachedAt: Date.now() });
            storage.setItem(String(key), payload);
            return true;
        } catch (e) {
            return false;
        }
    }

    function removeLocalCache(key) {
        const storage = getStorage();
        if (!storage || !key) return;
        try {
            storage.removeItem(String(key));
        } catch (e) {}
    }

    function readCachedContributors(ttlMs) {
        const entry = readLocalCache(CACHE_KEYS.CONTRIBUTORS, ttlMs);
        if (!entry || !Array.isArray(entry.data)) return null;
        return entry;
    }

    function writeCachedContributors(items) {
        if (!Array.isArray(items)) return false;
        const sanitized = items.map(toPublicContributor).filter(Boolean);
        return writeLocalCache(CACHE_KEYS.CONTRIBUTORS, sanitized);
    }

    function clearContributorsCache() {
        removeLocalCache(CACHE_KEYS.CONTRIBUTORS);
    }

    global.DSMNRUPoints = {
        PYQ_UPLOAD_REWARD_POINTS: PYQ_UPLOAD_REWARD_POINTS,
        PYQ_UPLOAD_REWARD_TYPE: PYQ_UPLOAD_REWARD_TYPE,
        REWARD_CONSENT_PURPOSE: REWARD_CONSENT_PURPOSE,
        SUBMISSION_STATUS: SUBMISSION_STATUS,
        CACHE_TTL_MS: CACHE_TTL_MS,
        CACHE_KEYS: CACHE_KEYS,
        normalizeRewardEmail: normalizeRewardEmail,
        isValidRewardEmail: isValidRewardEmail,
        rewardAccountKey: rewardAccountKey,
        submissionStatus: submissionStatus,
        submissionEmail: submissionEmail,
        maskRewardEmail: maskRewardEmail,
        sanitizeContributorCourse: sanitizeContributorCourse,
        parseContributorIdentity: parseContributorIdentity,
        formatContributorName: formatContributorName,
        contributorInitials: contributorInitials,
        extractSubmissionCourse: extractSubmissionCourse,
        toPublicContributor: toPublicContributor,
        readLocalCache: readLocalCache,
        writeLocalCache: writeLocalCache,
        removeLocalCache: removeLocalCache,
        readCachedContributors: readCachedContributors,
        writeCachedContributors: writeCachedContributors,
        clearContributorsCache: clearContributorsCache
    };
})(typeof window !== 'undefined' ? window : globalThis);
