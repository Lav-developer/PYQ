/**
 * Strict CORS and security-header configuration for the Cloudflare Worker API.
 *
 * Only exact matches from the production allowlist receive
 * `Access-Control-Allow-Origin`. Arbitrary origins are NEVER reflected and
 * wildcard `*` is NEVER emitted.
 */

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://dsmnru-pyq.email',
  'https://dsmnru-pyq.netlify.app',
];

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), payment=(), usb=()',
};

export function getAllowedOrigins() {
  if (typeof ALLOWED_ORIGINS !== 'undefined' && ALLOWED_ORIGINS) {
    const parsed = String(ALLOWED_ORIGINS)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s !== '*' && /^https?:\/\/[^*\s]+$/i.test(s));
    if (parsed.length > 0) return parsed;
  }
  return DEFAULT_ALLOWED_ORIGINS;
}

export function isOriginAllowed(origin) {
  if (!origin || typeof origin !== 'string') return false;
  const normalized = origin.trim();
  const allowed = getAllowedOrigins();
  return allowed.includes(normalized);
}

export function getCorsHeaders(request) {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    ...SECURITY_HEADERS,
  };

  if (origin && isOriginAllowed(origin)) {
    headers['Access-Control-Allow-Origin'] = origin.trim();
  }

  return headers;
}

export function handleOptions(request) {
  const origin = request.headers.get('Origin');
  const headers = getCorsHeaders(request);

  if (origin && !isOriginAllowed(origin)) {
    return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
      status: 403,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Vary': 'Origin',
        ...SECURITY_HEADERS,
      },
    });
  }

  return new Response(null, {
    status: 204,
    headers,
  });
}

export function withCors(request, response) {
  const corsHeaders = getCorsHeaders(request);
  const newHeaders = new Headers(response.headers);
  // Ensure disallowed origins never inherit a stray ACAO header.
  newHeaders.delete('Access-Control-Allow-Origin');
  for (const [key, value] of Object.entries(corsHeaders)) {
    newHeaders.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}
