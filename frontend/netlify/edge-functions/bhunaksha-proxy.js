const UPSTREAM_ORIGIN = 'https://upbhunaksha.gov.in';
const UPSTREAM_REFERER = `${UPSTREAM_ORIGIN}/home`;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ATTEMPT_TIMEOUT_MS = 4500;
const STICKY_COOKIE_NAME = 'vhgjtuufsm';
const POOL_NODES = [
  'rs1_upbhunaksha_gov_80',
  'rs3_upbhunaksha_gov_80',
  'rs2_upbhunaksha_gov_80',
];

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'content-length',
  'content-encoding',
  'set-cookie',
  'x-frame-options',
  'content-security-policy',
  'strict-transport-security',
]);

const IGNORED_CLIENT_COOKIE_PREFIXES = [
  '_ga',
  '_gid',
  '_gat',
  '_fbp',
  'nf_',
  '__nf',
  'netlify',
];

function parseClientCookies(rawCookie) {
  if (!rawCookie) return [];
  const pairs = [];
  for (const part of rawCookie.split(';')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    const lowerName = name.toLowerCase();
    if (IGNORED_CLIENT_COOKIE_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) {
      continue;
    }
    pairs.push({ name, value });
  }
  return pairs;
}

function buildCookieHeader(baseCookies, stickyValue) {
  const filtered = baseCookies.filter((c) => c.name !== STICKY_COOKIE_NAME);
  if (stickyValue) {
    filtered.push({ name: STICKY_COOKIE_NAME, value: stickyValue });
  }
  return filtered.map((c) => `${c.name}=${c.value}`).join('; ');
}

function getCandidateStickyValues(baseCookies) {
  const existing = baseCookies.find((c) => c.name === STICKY_COOKIE_NAME)?.value;
  const candidates = [];
  if (existing) candidates.push(existing);
  for (const node of POOL_NODES) {
    if (!candidates.includes(node)) candidates.push(node);
  }
  candidates.push(null); // Fallback without sticky cookie
  return candidates;
}

function getResponseSetCookies(headers) {
  if (typeof headers.getSetCookie === 'function') {
    try {
      return headers.getSetCookie();
    } catch {
      // Fall back to single-header lookup on older runtimes
    }
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function rewriteSetCookie(rawSetCookie, isHttps) {
  const parts = rawSetCookie
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const [nameValue, ...attrs] = parts;
  if (!nameValue.includes('=')) return null;

  const rewrittenAttrs = [];
  for (const attr of attrs) {
    const lower = attr.toLowerCase();
    if (
      lower.startsWith('domain=') ||
      lower.startsWith('path=') ||
      lower.startsWith('samesite=') ||
      lower === 'secure'
    ) {
      continue;
    }
    rewrittenAttrs.push(attr);
  }

  rewrittenAttrs.push('Path=/');
  rewrittenAttrs.push('SameSite=Lax');
  if (isHttps) {
    rewrittenAttrs.push('Secure');
  }

  return [nameValue, ...rewrittenAttrs].join('; ');
}

function buildUpstreamHeaders(request, method, bodyBytes, cookieHeader) {
  const headers = new Headers();
  headers.set('origin', UPSTREAM_ORIGIN);
  headers.set('referer', UPSTREAM_REFERER);
  headers.set('user-agent', USER_AGENT);
  headers.set(
    'accept',
    request.headers.get('accept') || 'application/json, text/plain, */*'
  );
  headers.set('accept-language', 'en-US,en;q=0.9');

  if (bodyBytes.byteLength > 0 || (method !== 'GET' && method !== 'HEAD')) {
    headers.set(
      'content-type',
      request.headers.get('content-type') || 'application/x-www-form-urlencoded'
    );
  }

  if (cookieHeader) {
    headers.set('cookie', cookieHeader);
  }

  return headers;
}

async function fetchWithTimeout(targetUrl, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(targetUrl, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export default async (request) => {
  try {
    const method = (request.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
          'access-control-allow-headers':
            'Content-Type, Accept, Authorization, X-Requested-With',
        },
      });
    }

    const url = new URL(request.url);
    const targetUrl = new URL(`${url.pathname}${url.search}`, UPSTREAM_ORIGIN);

    const isHttps =
      url.protocol === 'https:' ||
      request.headers.get('x-forwarded-proto') === 'https';

    let bodyBytes = new Uint8Array(0);
    if (method !== 'GET' && method !== 'HEAD') {
      bodyBytes = new Uint8Array(await request.arrayBuffer());
    }

    const baseCookies = parseClientCookies(request.headers.get('cookie') || '');
    const candidates = getCandidateStickyValues(baseCookies);

    let chosenRes = null;
    let chosenBytes = null;
    let chosenStickyValue = null;
    let lastError = null;

    for (const stickyValue of candidates) {
      const cookieHeader = buildCookieHeader(baseCookies, stickyValue);
      const headers = buildUpstreamHeaders(request, method, bodyBytes, cookieHeader);

      const init = {
        method,
        headers,
        redirect: 'manual',
      };
      if (method !== 'GET' && method !== 'HEAD' && bodyBytes.byteLength > 0) {
        init.body = bodyBytes;
      }

      try {
        const res = await fetchWithTimeout(
          targetUrl.toString(),
          init,
          ATTEMPT_TIMEOUT_MS
        );
        const resBytes = method === 'HEAD' ? null : await res.arrayBuffer();

        if (res.status < 500) {
          chosenRes = res;
          chosenBytes = resBytes;
          chosenStickyValue = stickyValue;
          break;
        }

        // Save last 5xx response in case every node fails
        chosenRes = res;
        chosenBytes = resBytes;
        chosenStickyValue = null;
      } catch (err) {
        lastError = err;
      }
    }

    if (!chosenRes) {
      return new Response(
        JSON.stringify({
          error: 'Edge Proxy Gateway Error',
          details: lastError?.message || 'Upstream connection failed',
        }),
        {
          status: 502,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
          },
        }
      );
    }

    const responseHeaders = new Headers();
    for (const [key, value] of chosenRes.headers.entries()) {
      const lower = key.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
      responseHeaders.set(lower, value);
    }

    // Only forward/persist sticky cookies from non-5xx responses
    if (chosenRes.status < 500) {
      let hasStickySetCookie = false;
      for (const rawCookie of getResponseSetCookies(chosenRes.headers)) {
        const rewritten = rewriteSetCookie(rawCookie, isHttps);
        if (rewritten) {
          if (rewritten.startsWith(`${STICKY_COOKIE_NAME}=`)) {
            hasStickySetCookie = true;
          }
          responseHeaders.append('set-cookie', rewritten);
        }
      }
      if (!hasStickySetCookie && chosenStickyValue) {
        const stickyCookie = rewriteSetCookie(
          `${STICKY_COOKIE_NAME}=${chosenStickyValue}; Path=/`,
          isHttps
        );
        if (stickyCookie) {
          responseHeaders.append('set-cookie', stickyCookie);
        }
      }
    }

    responseHeaders.set('access-control-allow-origin', '*');

    return new Response(chosenBytes, {
      status: chosenRes.status,
      headers: responseHeaders,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: 'Edge Proxy Error',
        details: err?.message || String(err),
      }),
      {
        status: 502,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
      }
    );
  }
};
