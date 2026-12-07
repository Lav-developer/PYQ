/**
 * DSMNRU PYQ — Client-Side SHA-256 Duplicate Hashing & Lazy PDF Watermarking (`pdf-lib`).
 *
 * Designed for externally hosted PDFs (`archive.org`, `catbox.moe`, `gofile.io`)
 * with zero server/storage overhead and zero startup cost (`pdf-lib` is loaded
 * lazily via CDN only when an upload or download watermark is actually requested).
 *
 * Public API: `window.DSMNRUPdfUtils`
 *  - `computeSha256Hex(fileOrBuffer)` -> lowercase 64-char hex SHA-256 digest
 *  - `isValidSha256(value)`           -> boolean
 *  - `checkDuplicateHash(apiBase, hash)` -> `{ exists, status, title, slug, ... }`
 *  - `loadPdfLib()`                   -> resolves to `window.PDFLib`
 *  - `watermarkPdfBytes(bytes, opts)` -> `{ bytes, watermarked, pageCount, reason? }`
 *  - `watermarkPdfFile(file, opts)`   -> `{ file, watermarked, pageCount, reason? }`
 *  - `downloadWatermarkedPdf(url, fileName, opts)` -> `{ ok, watermarked, fallback, reason? }`
 */
(function (global) {
    'use strict';

    const WATERMARK_TEXT = 'www.dsmnru-pyq.netlify.app \u2022 Free DSMNRU Academic Archive';
    const PDF_PRODUCER = 'DSMNRU Academic Archive (dsmnru-pyq.netlify.app)';
    const WATERMARK_FONT_SIZE = 8.5;
    const WATERMARK_COLOR = { r: 0.45, g: 0.45, b: 0.45 };
    const WATERMARK_BOTTOM_OFFSET = 12;
    const MAX_WATERMARK_BYTES = 10 * 1024 * 1024; // 10 MB safety cap
    const DOWNLOAD_FETCH_TIMEOUT_MS = 12000;

    const PDF_LIB_CDN_URLS = [
        'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
        'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js'
    ];

    const SHA256_RE = /^[a-f0-9]{64}$/;
    let pdfLibLoadPromise = null;

    function isValidSha256(value) {
        return typeof value === 'string' && SHA256_RE.test(value.trim().toLowerCase());
    }

    function normalizeSha256(value) {
        const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
        return SHA256_RE.test(clean) ? clean : '';
    }

    function hasPdfMagicBytes(bytes) {
        if (!bytes || bytes.length < 5) return false;
        // Allow leading UTF-8 BOM or whitespace up to 16 bytes before `%PDF-`.
        const scanEnd = Math.min(bytes.length - 5, 16);
        for (let i = 0; i <= scanEnd; i++) {
            if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44
                && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2D) {
                return true;
            }
        }
        return false;
    }

    async function toUint8Array(input) {
        if (input instanceof Uint8Array) return input;
        if (input instanceof ArrayBuffer) return new Uint8Array(input);
        if (ArrayBuffer.isView(input)) {
            return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        }
        if (input && typeof input.arrayBuffer === 'function') {
            const ab = await input.arrayBuffer();
            return new Uint8Array(ab);
        }
        if (typeof FileReader !== 'undefined' && input) {
            return new Promise(function (resolve, reject) {
                const reader = new FileReader();
                reader.onload = function () { resolve(new Uint8Array(reader.result)); };
                reader.onerror = function () { reject(reader.error || new Error('Failed to read file')); };
                reader.readAsArrayBuffer(input);
            });
        }
        throw new Error('Unsupported binary input for PDF processing');
    }

    function bytesToHex(buffer) {
        const arr = new Uint8Array(buffer);
        let hex = '';
        for (let i = 0; i < arr.length; i++) {
            hex += arr[i].toString(16).padStart(2, '0');
        }
        return hex;
    }

    /**
     * Compute SHA-256 hex digest of raw, unmodified PDF bytes using Web Crypto.
     * MUST be called BEFORE watermarking so duplicate checks match original files.
     */
    async function computeSha256Hex(fileOrBuffer) {
        const subtle = (global.crypto && global.crypto.subtle)
            || (typeof crypto !== 'undefined' && crypto && crypto.subtle);
        if (!subtle || typeof subtle.digest !== 'function') {
            return '';
        }
        const bytes = await toUint8Array(fileOrBuffer);
        const exactBuffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? bytes.buffer
            : bytes.slice().buffer;
        const digest = await subtle.digest('SHA-256', exactBuffer);
        return bytesToHex(digest);
    }

    /**
     * Query the Worker's consolidated `pyqs:hashes` index (`GET /api/check-hash?hash=<sha256>`).
     * Returns `{ exists: true, title, slug, status }` on HTTP 409 Conflict (or JSON `exists: true`).
     * Fails open (`exists: false, unchecked: true`) on transient network errors so uploads
     * are never unnecessarily blocked when the hash endpoint is unreachable.
     */
    async function checkDuplicateHash(apiBaseUrl, rawHash) {
        const hash = normalizeSha256(rawHash);
        if (!hash || typeof fetch !== 'function') {
            return { exists: false, hash: hash, unchecked: true };
        }
        const base = String(apiBaseUrl || '/api').replace(/\/+$/, '');
        const url = base + '/check-hash?hash=' + encodeURIComponent(hash);
        try {
            const res = await fetch(url, {
                method: 'GET',
                headers: { 'Accept': 'application/json' },
                cache: 'no-store'
            });
            let data = null;
            try { data = await res.json(); } catch (e) { data = null; }
            if (res.status === 409 || (data && data.exists === true)) {
                return {
                    exists: true,
                    hash: hash,
                    title: String((data && data.title) || 'Existing archive paper'),
                    slug: String((data && data.slug) || ''),
                    id: String((data && data.id) || ''),
                    status: String((data && data.status) || 'approved')
                };
            }
            if (res.ok) {
                return { exists: false, hash: hash };
            }
            return { exists: false, hash: hash, unchecked: true, httpStatus: res.status };
        } catch (err) {
            console.warn('Duplicate hash check skipped (network error):', err && err.message);
            return { exists: false, hash: hash, unchecked: true, error: err && err.message };
        }
    }

    function injectScript(src, timeoutMs) {
        const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 5000;
        return new Promise(function (resolve, reject) {
            if (typeof document === 'undefined' || !document.head) {
                reject(new Error('DOM unavailable for lazy script load'));
                return;
            }
            let settled = false;
            const timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                reject(new Error('Timed out loading ' + src));
            }, limit);
            const done = function (err, val) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) reject(err);
                else resolve(val);
            };
            const existing = document.querySelector('script[src="' + src + '"]');
            if (existing) {
                if (global.PDFLib) {
                    done(null, global.PDFLib);
                    return;
                }
                existing.addEventListener('load', function () {
                    if (global.PDFLib) done(null, global.PDFLib);
                    else done(new Error('PDFLib global missing after script load'));
                }, { once: true });
                existing.addEventListener('error', function () {
                    done(new Error('Failed to load ' + src));
                }, { once: true });
                return;
            }
            const script = document.createElement('script');
            script.src = src;
            script.async = true;
            script.crossOrigin = 'anonymous';
            script.onload = function () {
                if (global.PDFLib) done(null, global.PDFLib);
                else done(new Error('PDFLib global missing after script load'));
            };
            script.onerror = function () {
                script.remove();
                done(new Error('Failed to load ' + src));
            };
            document.head.appendChild(script);
        });
    }

    /**
     * Lazily load `pdf-lib` from CDN once when watermarking is actually requested.
     */
    async function loadPdfLib(options) {
        if (global.PDFLib && global.PDFLib.PDFDocument) {
            return global.PDFLib;
        }
        if (pdfLibLoadPromise) {
            return pdfLibLoadPromise;
        }
        const timeoutMs = options && options.scriptTimeoutMs;
        pdfLibLoadPromise = (async function () {
            let lastErr = null;
            for (let i = 0; i < PDF_LIB_CDN_URLS.length; i++) {
                try {
                    const lib = await injectScript(PDF_LIB_CDN_URLS[i], timeoutMs);
                    if (lib && lib.PDFDocument) return lib;
                } catch (err) {
                    lastErr = err;
                }
            }
            pdfLibLoadPromise = null;
            throw lastErr || new Error('Unable to load pdf-lib');
        })();
        return pdfLibLoadPromise;
    }

    /**
     * Stamp a subtle centered archive footer on every page of a PDF buffer
     * using `pdf-lib` (`8.5pt` Helvetica, `rgb(0.45, 0.45, 0.45)`, `12px` from bottom)
     * and set the PDF `Producer` metadata field.
     *
     * Always fails safe: encrypted or unreadable PDFs return the original
     * unmodified bytes with `watermarked: false`.
     */
    async function watermarkPdfBytes(pdfInput, options) {
        const opts = options || {};
        const originalBytes = await toUint8Array(pdfInput);
        if (!hasPdfMagicBytes(originalBytes)) {
            return { bytes: originalBytes, watermarked: false, pageCount: 0, reason: 'not_a_pdf' };
        }

        const text = typeof opts.text === 'string' && opts.text.trim() ? opts.text : WATERMARK_TEXT;
        const fontSize = Number(opts.fontSize) > 0 ? Number(opts.fontSize) : WATERMARK_FONT_SIZE;
        const bottomOffset = Number.isFinite(Number(opts.bottomOffset)) ? Number(opts.bottomOffset) : WATERMARK_BOTTOM_OFFSET;
        const colorSpec = opts.color || WATERMARK_COLOR;
        const producer = typeof opts.producer === 'string' && opts.producer.trim() ? opts.producer : PDF_PRODUCER;

        try {
            const pdfLib = opts.pdfLib || await loadPdfLib(opts);
            const PDFDocument = pdfLib.PDFDocument;
            const StandardFonts = pdfLib.StandardFonts;
            const rgb = pdfLib.rgb;

            const pdfDoc = await PDFDocument.load(originalBytes, {
                ignoreEncryption: false,
                updateMetadata: false
            });

            if (pdfDoc.isEncrypted) {
                return { bytes: originalBytes, watermarked: false, pageCount: 0, reason: 'encrypted_pdf' };
            }

            const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
            const textColor = rgb(colorSpec.r, colorSpec.g, colorSpec.b);
            const pages = pdfDoc.getPages();

            for (let i = 0; i < pages.length; i++) {
                const page = pages[i];
                const crop = typeof page.getCropBox === 'function' ? page.getCropBox() : null;
                const size = page.getSize();
                const boxX = crop && Number.isFinite(crop.x) ? crop.x : 0;
                const boxY = crop && Number.isFinite(crop.y) ? crop.y : 0;
                const width = crop && Number.isFinite(crop.width) && crop.width > 0 ? crop.width : size.width;

                // Shrink font gently on unusually narrow pages so the footer never clips.
                let activeSize = fontSize;
                let textWidth = font.widthOfTextAtSize(text, activeSize);
                const maxWidth = Math.max(40, width - 24);
                if (textWidth > maxWidth) {
                    activeSize = Math.max(6, (fontSize * maxWidth) / textWidth);
                    textWidth = font.widthOfTextAtSize(text, activeSize);
                }

                const drawX = boxX + Math.max(12, (width - textWidth) / 2);
                const drawY = boxY + bottomOffset;

                page.drawText(text, {
                    x: drawX,
                    y: drawY,
                    size: activeSize,
                    font: font,
                    color: textColor,
                    opacity: 0.9
                });
            }

            pdfDoc.setProducer(producer);
            const stampedBytes = await pdfDoc.save({ useObjectStreams: true });
            return {
                bytes: stampedBytes instanceof Uint8Array ? stampedBytes : new Uint8Array(stampedBytes),
                watermarked: true,
                pageCount: pages.length
            };
        } catch (err) {
            console.warn('PDF watermarking skipped (using unmodified original):', err && err.message);
            return {
                bytes: originalBytes,
                watermarked: false,
                pageCount: 0,
                reason: (err && err.message) || 'watermark_error'
            };
        }
    }

    /**
     * Watermark a browser `File` before upload. Preserves original file if
     * encrypted, unmodifiable, or if stamping would push it beyond `maxBytes`.
     */
    async function watermarkPdfFile(file, options) {
        if (!file) return { file: file, watermarked: false, pageCount: 0, reason: 'no_file' };
        const opts = options || {};
        const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_WATERMARK_BYTES;
        try {
            const result = await watermarkPdfBytes(file, opts);
            if (!result.watermarked || !result.bytes) {
                return { file: file, watermarked: false, pageCount: 0, reason: result.reason };
            }
            if (result.bytes.byteLength > maxBytes) {
                return { file: file, watermarked: false, pageCount: result.pageCount, reason: 'exceeds_max_size' };
            }
            const safeName = file.name && /\.pdf$/i.test(file.name) ? file.name : ((file.name || 'paper') + '.pdf');
            let outFile;
            if (typeof File === 'function') {
                outFile = new File([result.bytes], safeName, {
                    type: 'application/pdf',
                    lastModified: Date.now()
                });
            } else {
                outFile = new Blob([result.bytes], { type: 'application/pdf' });
                outFile.name = safeName;
            }
            return { file: outFile, watermarked: true, pageCount: result.pageCount };
        } catch (err) {
            return { file: file, watermarked: false, pageCount: 0, reason: (err && err.message) || 'file_error' };
        }
    }

    function sanitizeDownloadFilename(title, fallbackUrl) {
        let base = String(title || '').trim();
        if (!base && fallbackUrl) {
            try {
                const seg = new URL(fallbackUrl).pathname.split('/').pop() || '';
                base = decodeURIComponent(seg.replace(/\.pdf$/i, ''));
            } catch (e) {}
        }
        base = base
            .replace(/[\x00-\x1f<>:"/\\|?*]+/g, ' ')
            .replace(/\s+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 120) || 'DSMNRU-PYQ';
        return /\.pdf$/i.test(base) ? base : (base + '.pdf');
    }

    function triggerBlobDownload(bytes, fileName) {
        const blob = new Blob([bytes], { type: 'application/pdf' });
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = fileName;
        a.rel = 'noopener noreferrer';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
            try { URL.revokeObjectURL(objectUrl); } catch (e) {}
        }, 60000);
    }

    /**
     * Fetch an external PDF (e.g. `archive.org` / `catbox.moe`), apply the
     * archive footer watermark via `pdf-lib`, and trigger a `Blob` download.
     *
     * Falls back immediately to opening/downloading the direct URL when:
     *  - the host rejects CORS (`fetch()` throws)
     *  - the file exceeds 10 MB (`Content-Length` or actual `byteLength`)
     *  - the response is not HTTP 200 or not a raw PDF (`%PDF-`)
     *  - `fetch()` times out
     */
    async function downloadWatermarkedPdf(rawUrl, titleOrFileName, options) {
        const opts = options || {};
        const url = String(rawUrl || '').trim();
        const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_WATERMARK_BYTES;
        const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DOWNLOAD_FETCH_TIMEOUT_MS;
        const runFallback = function (reason) {
            if (typeof opts.onFallback === 'function') {
                opts.onFallback(url, reason);
            } else if (typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
                try {
                    window.open(url, '_blank', 'noopener,noreferrer');
                } catch (e) {
                    window.location.href = url;
                }
            }
            return { ok: true, watermarked: false, fallback: true, reason: reason };
        };

        if (!/^https?:\/\//i.test(url)) {
            return { ok: false, watermarked: false, fallback: false, reason: 'invalid_url' };
        }
        if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
            return runFallback('browser_unsupported');
        }

        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timerId = controller ? setTimeout(function () {
            try { controller.abort(); } catch (e) {}
        }, timeoutMs) : null;

        try {
            if (typeof opts.onStatus === 'function') opts.onStatus('fetching');
            const res = await fetch(url, {
                method: 'GET',
                mode: 'cors',
                credentials: 'omit',
                signal: controller ? controller.signal : undefined
            });
            if (!res.ok) {
                return runFallback('http_' + res.status);
            }

            const declaredLen = parseInt(res.headers && res.headers.get ? (res.headers.get('Content-Length') || '0') : '0', 10);
            if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
                if (controller) {
                    try { controller.abort(); } catch (e) {}
                }
                return runFallback('exceeds_10mb');
            }

            const buffer = await res.arrayBuffer();
            const rawBytes = new Uint8Array(buffer);
            if (rawBytes.byteLength === 0 || rawBytes.byteLength > maxBytes) {
                return runFallback(rawBytes.byteLength > maxBytes ? 'exceeds_10mb' : 'empty_response');
            }
            if (!hasPdfMagicBytes(rawBytes)) {
                return runFallback('not_a_pdf');
            }

            if (typeof opts.onStatus === 'function') opts.onStatus('watermarking');
            const stamped = await watermarkPdfBytes(rawBytes, opts);
            const fileName = sanitizeDownloadFilename(titleOrFileName, url);
            triggerBlobDownload(stamped.bytes, fileName);
            return {
                ok: true,
                watermarked: Boolean(stamped.watermarked),
                fallback: false,
                pageCount: stamped.pageCount || 0,
                fileName: fileName,
                reason: stamped.reason
            };
        } catch (err) {
            return runFallback((err && err.name === 'AbortError') ? 'timeout' : 'cors_or_network');
        } finally {
            if (timerId !== null) clearTimeout(timerId);
        }
    }

    global.DSMNRUPdfUtils = {
        WATERMARK_TEXT: WATERMARK_TEXT,
        PDF_PRODUCER: PDF_PRODUCER,
        WATERMARK_FONT_SIZE: WATERMARK_FONT_SIZE,
        WATERMARK_COLOR: WATERMARK_COLOR,
        WATERMARK_BOTTOM_OFFSET: WATERMARK_BOTTOM_OFFSET,
        MAX_WATERMARK_BYTES: MAX_WATERMARK_BYTES,
        PDF_LIB_CDN_URLS: PDF_LIB_CDN_URLS,
        isValidSha256: isValidSha256,
        normalizeSha256: normalizeSha256,
        hasPdfMagicBytes: hasPdfMagicBytes,
        computeSha256Hex: computeSha256Hex,
        checkDuplicateHash: checkDuplicateHash,
        loadPdfLib: loadPdfLib,
        watermarkPdfBytes: watermarkPdfBytes,
        watermarkPdfFile: watermarkPdfFile,
        sanitizeDownloadFilename: sanitizeDownloadFilename,
        downloadWatermarkedPdf: downloadWatermarkedPdf
    };
})(typeof window !== 'undefined' ? window : globalThis);
