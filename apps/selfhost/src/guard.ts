/**
 * DNS-rebinding protection for a server that listens on a local address.
 *
 * The MCP transport spec says a server MUST validate `Origin` and answer 403 when it is present and invalid, SHOULD
 * bind to localhost when run locally, and SHOULD authenticate every connection
 * (https://modelcontextprotocol.io/specification/latest/basic/transports/streamable-http, "Security Warning").
 * A rebinding page reaches this server under its own host name, so two checks stop it before the token is even read:
 *
 * - `Host` must be a name this server is configured to answer to (loopback, plus `ALLOWED_HOSTS`);
 * - `Origin`, when a browser sends one, must be the same host as `Host`. Callers that are not browsers send no
 *   `Origin` and pass. `apps/mcp` applies the same same-origin rule to the hosted Worker.
 */

/** The request's `Host` as a normalised host (`name` or `name:port`) and its bare name, or null when it is not one. */
function parseHost(value: string | null, scheme: string): { host: string; hostname: string } | null {
  if (value === null || value === '' || /[\s/\\?#@]/.test(value)) return null;
  try {
    const url = new URL(`${scheme}//${value}`);
    if (url.hostname === '') return null;
    return { host: url.host.toLowerCase(), hostname: url.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

/** True when the request may proceed to authentication. */
export function passesHostAndOrigin(request: Request, allowedHosts: readonly string[]): boolean {
  const host = parseHost(request.headers.get('host'), 'http:');
  if (host === null || !allowedHosts.includes(host.hostname)) return false;

  const origin = request.headers.get('origin');
  if (origin === null) return true;

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false; // "null" and anything else that is not an origin.
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  // The default port is dropped by the URL parser for the Origin's own scheme, so read `Host` under that scheme too.
  const sameScheme = parseHost(request.headers.get('host'), parsed.protocol);
  return sameScheme !== null && parsed.host.toLowerCase() === sameScheme.host;
}
