/**
 * The one origin allowed to drive the Connect JSON surfaces from a browser, and
 * the one place that decides what it is.
 *
 * Both Workers answer CORS for the dashboard only, and `apps/auth` follows a
 * `return` URL only when it lies on that origin. Two copies of that decision
 * would drift; an open redirect on the sign-in route is an account-phishing
 * surface, and a wildcard origin on a credentialed route lets any site act as
 * the signed-in person. So the allow-list is exact strings, never a pattern, and
 * a wrong or missing answer is "not allowed".
 *
 * The decision keys on the issuer the Worker was configured with, the same
 * value that already decides the session cookie's `Domain`: a production issuer
 * allows the production dashboard, a local one allows the local dashboard, and
 * anything else (a preview deployment, a malformed value) allows nothing.
 */

export const DASHBOARD_ORIGIN = 'https://dash.eisora.syn-forge.com';
/** `apps/dashboard`'s dev server. `127.0.0.1`, not `localhost`: cookies are per host, and the Workers share it. */
export const LOCAL_DASHBOARD_ORIGIN = 'http://127.0.0.1:3101';

const PREFLIGHT_MAX_AGE_SECONDS = '600';
const ALLOWED_REQUEST_HEADERS = 'Content-Type, Accept';

/** The dashboard origins this deployment trusts. Empty when the issuer is neither ours nor local. */
export function dashboardOrigins(issuer: string): readonly string[] {
  let hostname: string;
  try {
    hostname = new URL(issuer).hostname;
  } catch {
    return [];
  }
  if (hostname === 'syn-forge.com' || hostname.endsWith('.syn-forge.com')) return [DASHBOARD_ORIGIN];
  if (hostname === '127.0.0.1') return [LOCAL_DASHBOARD_ORIGIN];
  return [];
}

/** The request's `Origin` when it is an allowed dashboard origin, else null. Exact string match. */
export function allowedDashboardOrigin(origin: string | null, issuer: string): string | null {
  if (origin === null) return null;
  return dashboardOrigins(issuer).includes(origin) ? origin : null;
}

/**
 * The URL to send a person back to after sign-in, or null to ignore the
 * parameter. Only an absolute URL whose origin is an allowed dashboard origin
 * qualifies; a relative URL, another scheme, another host, a userinfo trick and
 * a fragment are all dropped rather than followed.
 */
export function dashboardReturnUrl(value: string | null, issuer: string): string | null {
  if (value === null) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (!dashboardOrigins(issuer).includes(url.origin)) return null;
  url.hash = '';
  return url.toString();
}

function withVary(headers: Headers, field: string): void {
  const existing = headers.get('vary');
  if (existing === null) {
    headers.set('vary', field);
    return;
  }
  const present = existing.split(',').some((part) => part.trim().toLowerCase() === field.toLowerCase());
  if (!present) headers.set('vary', `${existing}, ${field}`);
}

function allowOrigin(headers: Headers, origin: string): void {
  headers.set('access-control-allow-origin', origin);
  headers.set('access-control-allow-credentials', 'true');
}

/**
 * The response with CORS applied for this request. `Vary: Origin` is always set,
 * because the answer depends on the `Origin` header; the allow headers are set
 * only for an allowed dashboard origin, so every other origin gets none.
 */
export function withDashboardCors(request: Request, response: Response, issuer: string): Response {
  const headers = new Headers(response.headers);
  withVary(headers, 'Origin');
  const origin = allowedDashboardOrigin(request.headers.get('origin'), issuer);
  if (origin !== null) allowOrigin(headers, origin);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The answer to an `OPTIONS` preflight from an allowed dashboard origin, or null
 * when the origin is not one: the caller decides what an unlisted origin gets,
 * and it never gets an allow header from here.
 */
export function dashboardPreflight(request: Request, issuer: string, allowedMethods: string): Response | null {
  if (request.method !== 'OPTIONS') return null;
  const origin = allowedDashboardOrigin(request.headers.get('origin'), issuer);
  if (origin === null) return null;

  const headers = new Headers({
    'access-control-allow-methods': allowedMethods,
    'access-control-allow-headers': ALLOWED_REQUEST_HEADERS,
    'access-control-max-age': PREFLIGHT_MAX_AGE_SECONDS,
    'cache-control': 'no-store',
  });
  allowOrigin(headers, origin);
  withVary(headers, 'Origin');
  return new Response(null, { status: 204, headers });
}
