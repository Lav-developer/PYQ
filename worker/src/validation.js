/**
 * Input validation, upload MIME/size verification, and public PII sanitization utilities.
 */

export const ALLOWED_UPLOAD_MIME_TYPES = Object.freeze([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const MAX_UPLOAD_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_EXTENSION_BY_MIME = Object.freeze({
  'application/pdf': ['.pdf'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
});

export const ALLOWED_REPORT_TYPES = Object.freeze([
  'broken_link',
  'pyq_request',
  'copyright_takedown',
  'privacy_takedown',
  'prohibited_content',
  'grievance',
]);

export const TAKEDOWN_REPORT_TYPES = new Set([
  'copyright_takedown',
  'privacy_takedown',
  'prohibited_content',
  'grievance',
]);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const INLINE_EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const PII_KEY_PATTERN = /(email|phone|mobile|whatsapp|aadhaar|pan_?no|contact_?no|telephone|^tel$|reviewedby|ipaddress|^ip$|password|token|secret)/i;

const EXPLICIT_PII_FIELDS = new Set([
  'email',
  'studentEmail',
  'userEmail',
  'uploaderEmail',
  'contactEmail',
  'authorEmail',
  'signupEmail',
  'reporterEmail',
  'phone',
  'phoneNumber',
  'studentPhone',
  'userPhone',
  'mobile',
  'whatsapp',
  'reviewedBy',
  'userId',
  'uid',
  'ip',
  'ipAddress',
  '_firestoreName',
  'makeSubscriberSynced',
  'makeSubscriberSyncInProgress',
  'makeSubscriberSyncSource',
  'makeSubscriberSyncError',
]);

export function sanitizeSearchQuery(query) {
  if (!query) return '';
  return String(query)
    .trim()
    .slice(0, 200)
    .replace(/[<>]/g, '');
}

export function normalizePlainText(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
}

export function normalizeRewardEmail(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().toLowerCase();
}

export function isValidEmail(raw) {
  const email = normalizeRewardEmail(raw);
  if (!email || email.length > 160) return false;
  return EMAIL_PATTERN.test(email);
}

/** Deterministic Firestore doc id matching root `points.js`. */
export function rewardAccountKey(raw) {
  const email = normalizeRewardEmail(raw);
  if (!email) return '';
  return email.replace(/[^a-z0-9]/g, '_');
}

export function parsePagination(params) {
  let page = parseInt(params.get('page'), 10);
  let limit = parseInt(params.get('limit'), 10);

  if (Number.isNaN(page)) page = 1;
  if (Number.isNaN(limit)) limit = 20;

  if (page < 1) page = 1;
  if (page > 100) page = 100;
  if (limit < 1) limit = 1;
  if (limit > 100) limit = 100;

  return { page, limit };
}

export function validateSort(sort) {
  const allowed = ['newest', 'popular', 'az', 'za', 'oldest'];
  if (sort && allowed.includes(sort)) {
    return sort;
  }
  return 'newest';
}

export function validateFilters(params) {
  const filters = {};

  const course = params.get('course');
  if (course && course.trim()) {
    filters.course = course.trim().slice(0, 100);
  }

  const semester = params.get('semester');
  if (semester && semester.trim()) {
    const sem = semester.trim().toLowerCase();
    if (/^(1st|2nd|3rd|4th|5th|6th|7th|8th)$/.test(sem)) {
      filters.semester = sem;
    }
  }

  const session = params.get('session');
  if (session && session.trim()) {
    filters.session = session.trim().slice(0, 20);
  }

  const year = params.get('year');
  if (year && year.trim()) {
    filters.year = year.trim().slice(0, 20);
  }

  return filters;
}

export function isValidDocId(id) {
  if (!id) return false;
  if (typeof id !== 'string') return false;
  if (id.length > 1500) return false;
  return /^[a-zA-Z0-9_\-./]+$/.test(id);
}

export async function parseJSONBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// ── Strict upload MIME-type, magic-byte & file-size validation ─────

export function isAllowedUploadMimeType(mimeType) {
  if (!mimeType || typeof mimeType !== 'string') return false;
  const normalized = mimeType.split(';')[0].trim().toLowerCase();
  return ALLOWED_UPLOAD_MIME_TYPES.includes(normalized);
}

/**
 * Inspect leading magic bytes of a file buffer to confirm it matches the
 * declared MIME type (defense-in-depth against spoofed Content-Type headers).
 */
export function verifyFileMagicBytes(bytes, mimeType) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false;
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();

  if (mime === 'application/pdf') {
    // %PDF-
    return bytes.length >= 5
      && bytes[0] === 0x25
      && bytes[1] === 0x50
      && bytes[2] === 0x44
      && bytes[3] === 0x46
      && bytes[4] === 0x2d;
  }

  if (mime === 'image/jpeg') {
    // FF D8 FF
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }

  if (mime === 'image/png') {
    // 89 50 4E 47 0D 0A 1A 0A
    return bytes.length >= 8
      && bytes[0] === 0x89
      && bytes[1] === 0x50
      && bytes[2] === 0x4e
      && bytes[3] === 0x47
      && bytes[4] === 0x0d
      && bytes[5] === 0x0a
      && bytes[6] === 0x1a
      && bytes[7] === 0x0a;
  }

  if (mime === 'image/webp') {
    // RIFF....WEBP
    return bytes.length >= 12
      && bytes[0] === 0x52
      && bytes[1] === 0x49
      && bytes[2] === 0x46
      && bytes[3] === 0x46
      && bytes[8] === 0x57
      && bytes[9] === 0x45
      && bytes[10] === 0x42
      && bytes[11] === 0x50;
  }

  return false;
}

/**
 * Validate an uploaded file's MIME type, extension, size (<= 10 MB), and
 * optional magic bytes.
 */
export function validateUploadFile({ fileName = '', mimeType = '', size = 0, headerBytes = null }) {
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (!isAllowedUploadMimeType(cleanMime)) {
    return {
      ok: false,
      status: 415,
      error: `Unsupported file type. Allowed types: ${ALLOWED_UPLOAD_MIME_TYPES.join(', ')}.`,
    };
  }

  const cleanName = normalizePlainText(fileName);
  if (!cleanName || cleanName.length > 200) {
    return {
      ok: false,
      status: 400,
      error: 'A valid file name (1–200 characters) is required.',
    };
  }

  const lowerName = cleanName.toLowerCase();
  const validExts = ALLOWED_EXTENSION_BY_MIME[cleanMime] || [];
  if (!validExts.some((ext) => lowerName.endsWith(ext))) {
    return {
      ok: false,
      status: 415,
      error: `File extension does not match MIME type ${cleanMime}.`,
    };
  }

  const numericSize = Number(size);
  if (!Number.isFinite(numericSize) || numericSize <= 0) {
    return {
      ok: false,
      status: 400,
      error: 'Uploaded file cannot be empty.',
    };
  }

  if (numericSize > MAX_UPLOAD_FILE_SIZE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'File exceeds the maximum allowed size of 10 MB.',
    };
  }

  if (headerBytes !== null && headerBytes !== undefined) {
    if (!verifyFileMagicBytes(headerBytes, cleanMime)) {
      return {
        ok: false,
        status: 415,
        error: 'File content signature does not match the declared file type.',
      };
    }
  }

  return {
    ok: true,
    value: {
      fileName: cleanName,
      mimeType: cleanMime,
      size: Math.floor(numericSize),
    },
  };
}

export function validateUploadMetadata(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const title = normalizePlainText(body.title);
  if (title.length < 3 || title.length > 200) {
    return { ok: false, status: 400, error: 'Title must be between 3 and 200 characters.' };
  }

  const studentName = normalizePlainText(body.studentName || body.name);
  if (studentName.length < 2 || studentName.length > 80) {
    return { ok: false, status: 400, error: 'Your name must be between 2 and 80 characters.' };
  }

  const studentEmail = normalizeRewardEmail(body.studentEmail || body.email);
  if (!isValidEmail(studentEmail)) {
    return { ok: false, status: 400, error: 'A valid email address is required.' };
  }

  const course = normalizePlainText(body.course).slice(0, 100);
  const semester = normalizePlainText(body.semester).slice(0, 40);

  if (body.privacyConsent !== true) {
    return {
      ok: false,
      status: 400,
      error: 'Explicit consent to process your Name and Email is required under the DPDP Act.',
    };
  }

  if (body.contentDeclaration !== true) {
    return {
      ok: false,
      status: 400,
      error: 'You must confirm the authentic educational document and no-personal-data declaration.',
    };
  }

  let downloadUrl = '';
  if (body.downloadUrl !== undefined && body.downloadUrl !== null && String(body.downloadUrl).trim() !== '') {
    downloadUrl = String(body.downloadUrl).trim();
    if (downloadUrl.length > 500 || !/^https:\/\/(?:[a-z0-9-]+\.)*gofile\.io\/.+$/i.test(downloadUrl)) {
      return {
        ok: false,
        status: 400,
        error: 'downloadUrl must be a valid https gofile.io URL.',
      };
    }
  }

  return {
    ok: true,
    value: {
      title,
      studentName,
      studentEmail,
      course,
      semester,
      downloadUrl,
      privacyConsent: true,
      contentDeclaration: true,
      consentVersion: normalizePlainText(body.consentVersion || '1.0').slice(0, 20) || '1.0',
    },
  };
}

// ── Public report / PYQ request / takedown validation ─────────────

export function validatePublicReportPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const type = normalizePlainText(body.type).toLowerCase();
  if (!ALLOWED_REPORT_TYPES.includes(type)) {
    return {
      ok: false,
      error: `Invalid report type. Allowed types: ${ALLOWED_REPORT_TYPES.join(', ')}.`,
    };
  }

  if (body.privacyConsent !== true) {
    return {
      ok: false,
      error: 'Affirmative privacy consent is required before submitting this form.',
    };
  }

  const rawEmail = normalizeRewardEmail(body.email);
  const isTakedown = TAKEDOWN_REPORT_TYPES.has(type);
  if (isTakedown && !rawEmail) {
    return {
      ok: false,
      error: 'Contact email is required for takedown and grievance requests so we can acknowledge within 24 hours.',
    };
  }
  if (rawEmail && !isValidEmail(rawEmail)) {
    return { ok: false, error: 'Please provide a valid email address.' };
  }

  const consentVersion = normalizePlainText(body.consentVersion || '1.0').slice(0, 20) || '1.0';
  const paperUrl = normalizePlainText(body.paperUrl || body.url).slice(0, 500);
  if (paperUrl && !/^https?:\/\//i.test(paperUrl)) {
    return { ok: false, error: 'Reference URL must start with http:// or https://.' };
  }

  if (type === 'pyq_request') {
    const course = normalizePlainText(body.course);
    const subject = normalizePlainText(body.subject);
    const semester = normalizePlainText(body.semester);
    const session = normalizePlainText(body.session);

    if (!course || course.length > 100) {
      return { ok: false, error: 'Course is required (max 100 characters).' };
    }
    if (!subject || subject.length > 200) {
      return { ok: false, error: 'Subject is required (max 200 characters).' };
    }
    if (!semester || semester.length > 40) {
      return { ok: false, error: 'Semester is required (max 40 characters).' };
    }
    if (session.length > 40) {
      return { ok: false, error: 'Session must be 40 characters or fewer.' };
    }

    return {
      ok: true,
      value: {
        type,
        course,
        subject,
        semester,
        session: session || null,
        email: rawEmail || null,
        privacyConsent: true,
        consentVersion,
      },
    };
  }

  const title = normalizePlainText(body.title);
  const course = normalizePlainText(body.course);
  const details = normalizePlainText(body.details);
  const complainantName = normalizePlainText(body.complainantName || body.name);

  if (!title || title.length > 200) {
    return { ok: false, error: 'Paper title or subject is required (max 200 characters).' };
  }
  if (course.length > 100) {
    return { ok: false, error: 'Course must be 100 characters or fewer.' };
  }
  if (!isTakedown && !course) {
    return { ok: false, error: 'Course is required for broken link reports.' };
  }
  if (!details || details.length < 5 || details.length > 2000) {
    return { ok: false, error: 'Details must be between 5 and 2000 characters.' };
  }
  if (complainantName.length > 100) {
    return { ok: false, error: 'Complainant name must be 100 characters or fewer.' };
  }

  return {
    ok: true,
    value: {
      type,
      title,
      course: course || 'General',
      details,
      complainantName: complainantName || null,
      paperUrl: paperUrl || null,
      email: rawEmail || null,
      isTakedown,
      privacyConsent: true,
      consentVersion,
    },
  };
}

// ── Public PII stripping (DPDP Act data protection) ───────────────

export function sanitizeDisplayName(raw) {
  const text = normalizePlainText(raw);
  if (!text) return '';
  if (INLINE_EMAIL_PATTERN.test(text)) {
    const local = text.split('@')[0].trim();
    return local || 'Student Contributor';
  }
  return text;
}

/**
 * Strip raw email addresses, phone numbers, internal Firestore paths, and
 * user identifiers from any PYQ document returned by public endpoints.
 */
export function sanitizePublicPyq(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const clean = {};
  for (const [key, value] of Object.entries(doc)) {
    if (EXPLICIT_PII_FIELDS.has(key) || PII_KEY_PATTERN.test(key)) {
      continue;
    }
    if (key === 'studentName' || key === 'contributorName' || key === 'uploadedBy' || key === 'author') {
      if (typeof value === 'string') {
        clean[key] = sanitizeDisplayName(value);
      }
      continue;
    }
    if (typeof value === 'string' && EMAIL_PATTERN.test(value.trim())) {
      // Never emit a bare email value in an unknown public field.
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export const ALLOWED_CONTRIBUTOR_ROLES = [
  'PYQs Provider',
  'Syllabus Provider',
  'PYQs + Syllabus Provider',
];

/**
 * Sanitize a contributor course label (e.g. "B.Tech", "B.A.").
 * Strips stray braces, rejects inline emails, returns '' when empty.
 */
export function sanitizeContributorCourse(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = normalizePlainText(String(raw).replace(/[{}]/g, ' ')).trim();
  if (!cleaned) return '';
  if (INLINE_EMAIL_PATTERN.test(cleaned)) return '';
  return cleaned.slice(0, 60);
}

/**
 * Parse a contributor's base name and optional course, avoiding double-bracing
 * legacy entries already saved as "Name {Course}".
 * Returns `{ name, course, formattedName }`.
 */
export function parseContributorIdentity(rawName, rawCourse) {
  let baseRaw = normalizePlainText(rawName == null ? '' : String(rawName));
  let embeddedCourse = '';

  const braceMatch = baseRaw.match(/^(.*?)\s*\{([^}]*)\}\s*$/);
  if (braceMatch) {
    const candidateName = braceMatch[1].trim();
    const candidateCourse = braceMatch[2].trim();
    if (candidateName) {
      baseRaw = candidateName;
      embeddedCourse = candidateCourse;
    }
  }

  const safeName = sanitizeDisplayName(baseRaw) || '';
  const safeCourse = sanitizeContributorCourse(rawCourse) || sanitizeContributorCourse(embeddedCourse);
  const formattedName = safeName
    ? (safeCourse ? `${safeName} {${safeCourse}}` : safeName)
    : '';

  return {
    name: safeName,
    course: safeCourse,
    formattedName,
  };
}

/**
 * Format a contributor display string as `Name {Course}`, or cleanly as `Name`
 * when no course is present (never empty `{}` braces).
 */
export function formatContributorDisplayName(rawName, rawCourse) {
  return parseContributorIdentity(rawName, rawCourse).formattedName;
}

/**
 * Derive up to 4 uppercase initials from a contributor's base name.
 */
export function contributorInitials(rawName) {
  const { name } = parseContributorIdentity(rawName, '');
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.replace(/[^a-zA-Z0-9]/g, '')[0] || '')
    .filter(Boolean)
    .join('')
    .toUpperCase()
    .slice(0, 4);
  return initials || 'SC';
}

/**
 * Validate admin payload for POST /api/contributors/auto-register.
 */
export function validateAutoRegisterContributorPayload(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const email = normalizeRewardEmail(body.email || body.studentEmail);
  if (!email || email.length > 160 || !EMAIL_PATTERN.test(email)) {
    return { ok: false, status: 400, error: 'A valid contributor email address is required.' };
  }

  const rawCoursePrimary = sanitizeContributorCourse(body.course);
  const rawCourseFallback = sanitizeContributorCourse(body.studentCourse);
  const effectiveCourse = rawCoursePrimary
    || (rawCourseFallback && rawCourseFallback.toLowerCase() !== 'general' ? rawCourseFallback : '');

  const rawNameInput = normalizePlainText(body.name || body.studentName || '');
  const parsed = parseContributorIdentity(rawNameInput || email, effectiveCourse);
  const finalName = (parsed.name || 'Student Contributor').slice(0, 100);
  const finalCourse = parsed.course;

  const requestedRole = normalizePlainText(body.role || '');
  const role = ALLOWED_CONTRIBUTOR_ROLES.includes(requestedRole)
    ? requestedRole
    : 'PYQs Provider';

  const rawPoints = Number(body.points);
  const points = (body.points !== undefined && body.points !== null && Number.isFinite(rawPoints) && rawPoints >= 0)
    ? Math.floor(rawPoints)
    : undefined;

  const submissionId = normalizePlainText(body.submissionId || '').slice(0, 128);

  return {
    ok: true,
    value: {
      email,
      name: finalName,
      course: finalCourse,
      formattedName: finalCourse ? `${finalName} {${finalCourse}}` : finalName,
      avatar: contributorInitials(finalName),
      role,
      points,
      submissionId,
    },
  };
}

/**
 * Return ONLY public contributor display fields:
 *   id, name, course, displayName, formattedName, avatar, role, optional points & contributions.
 * Never returns email addresses, phone numbers, or user account UIDs.
 */
export function sanitizePublicContributor(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const fallbackStudentCourse = typeof doc.studentCourse === 'string'
    && !/^general$/i.test(doc.studentCourse.trim())
    ? doc.studentCourse
    : '';
  const rawCourse = doc.course || doc.branch || doc.department || fallbackStudentCourse || '';
  const parsed = parseContributorIdentity(doc.name || doc.displayName || '', rawCourse);
  const displayName = parsed.course ? `${parsed.name} {${parsed.course}}` : parsed.name;
  const parsedPoints = Number(doc.points);
  const rawContributions = doc.contributions !== undefined ? doc.contributions : doc.approvedCount;
  const parsedContributions = Number(rawContributions);
  const safeAvatar = typeof doc.avatar === 'string' ? normalizePlainText(doc.avatar).slice(0, 4) : '';
  const out = {
    id: doc.id || '',
    name: parsed.name,
    course: parsed.course,
    displayName,
    formattedName: displayName,
    avatar: safeAvatar || (parsed.name ? contributorInitials(parsed.name) : ''),
    role: typeof doc.role === 'string' ? doc.role : '',
  };
  if (doc.points !== undefined && doc.points !== null && Number.isFinite(parsedPoints) && parsedPoints >= 0) {
    out.points = Math.floor(parsedPoints);
  }
  if (rawContributions !== undefined && rawContributions !== null && Number.isFinite(parsedContributions) && parsedContributions >= 0) {
    out.contributions = Math.floor(parsedContributions);
  }
  return out;
}
