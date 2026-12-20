import {
  allowedDashboardOrigin,
  DASHBOARD_ORIGIN,
  dashboardOrigins,
  dashboardPreflight,
  dashboardReturnUrl,
  LOCAL_DASHBOARD_ORIGIN,
  withDashboardCors,
} from '@zmcp/core';
import { describe, expect, it } from 'vitest';

/**
 * The dashboard allow-list that both Workers consult. Two things hang on it: the
 * `return` URL the sign-in follows (an open redirect there is an account-phishing
 * surface) and the origins the credentialed Connect JSON answers CORS for.
 */

const PRODUCTION = 'https://auth.syn-forge.com';
const LOCAL = 'http://127.0.0.1:8788';

function request(origin: string | null, method = 'GET'): Request {
  const headers: Record<string, string> = {};
  if (origin !== null) headers.origin = origin;
  return new Request('https://zotero-mcp.syn-forge.com/connect/state', { method, headers });
}

describe('which dashboard origins a deployment trusts', () => {
  it('trusts the production dashboard for a production issuer, and only it', () => {
    expect(dashboardOrigins(PRODUCTION)).toEqual([DASHBOARD_ORIGIN]);
    expect(dashboardOrigins('https://zotero-mcp.syn-forge.com')).toEqual([DASHBOARD_ORIGIN]);
  });

  it('trusts the local dashboard for a local issuer, and not the production one', () => {
    expect(dashboardOrigins(LOCAL)).toEqual([LOCAL_DASHBOARD_ORIGIN]);
  });

  it('trusts nothing for a preview host, a lookalike host or an unreadable issuer', () => {
    expect(dashboardOrigins('https://zotero-mcp-auth.example.workers.dev')).toEqual([]);
    expect(dashboardOrigins('https://auth.syn-forge.com.evil.example')).toEqual([]);
    expect(dashboardOrigins('https://evilsyn-forge.com')).toEqual([]);
    expect(dashboardOrigins('not a url')).toEqual([]);
  });
});

describe('the return URL', () => {
  it('follows the dashboard origin, keeping its path and query', () => {
    expect(dashboardReturnUrl('https://dash.eisora.syn-forge.com/', PRODUCTION)).toBe(
      'https://dash.eisora.syn-forge.com/',
    );
    expect(dashboardReturnUrl('https://dash.eisora.syn-forge.com/connect?a=1', PRODUCTION)).toBe(
      'https://dash.eisora.syn-forge.com/connect?a=1',
    );
    expect(dashboardReturnUrl('http://127.0.0.1:3101/', LOCAL)).toBe('http://127.0.0.1:3101/');
  });

  it('refuses an unlisted origin, however it is dressed', () => {
    for (const hostile of [
      'https://evil.example/',
      'https://dash.eisora.syn-forge.com.evil.example/',
      'https://dash.eisora.syn-forge.com@evil.example/',
      'https://evil.example\\@dash.eisora.syn-forge.com/',
      'https://user:pass@dash.eisora.syn-forge.com/',
      'http://dash.eisora.syn-forge.com/',
      'https://dash.eisora.syn-forge.com:8443/',
      'https://syn-forge.com/',
      '//evil.example/',
      '/connect',
      'javascript:alert(1)',
      'data:text/html,x',
      '',
    ]) {
      expect(dashboardReturnUrl(hostile, PRODUCTION), hostile).toBeNull();
    }
  });

  it('does not accept the other deployment’s dashboard', () => {
    expect(dashboardReturnUrl('http://127.0.0.1:3101/', PRODUCTION)).toBeNull();
    expect(dashboardReturnUrl('https://dash.eisora.syn-forge.com/', LOCAL)).toBeNull();
  });

  it('is absent when nothing was asked', () => {
    expect(dashboardReturnUrl(null, PRODUCTION)).toBeNull();
  });

  it('drops a fragment rather than carrying it', () => {
    expect(dashboardReturnUrl('https://dash.eisora.syn-forge.com/#x', PRODUCTION)).toBe(
      'https://dash.eisora.syn-forge.com/',
    );
  });
});

describe('CORS for the dashboard', () => {
  it('echoes an allowed origin with credentials and Vary, and nothing for any other', () => {
    const allowed = withDashboardCors(request(DASHBOARD_ORIGIN), new Response('{}'), PRODUCTION);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(DASHBOARD_ORIGIN);
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');
    expect(allowed.headers.get('vary')).toBe('Origin');

    for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1:3101', null]) {
      const refused = withDashboardCors(request(origin), new Response('{}'), PRODUCTION);
      expect(refused.headers.get('access-control-allow-origin'), String(origin)).toBeNull();
      expect(refused.headers.get('access-control-allow-credentials'), String(origin)).toBeNull();
      expect(refused.headers.get('vary')).toBe('Origin');
    }
  });

  it('never answers a wildcard', () => {
    const response = withDashboardCors(request(DASHBOARD_ORIGIN), new Response('{}'), PRODUCTION);
    expect(response.headers.get('access-control-allow-origin')).not.toBe('*');
  });

  it('keeps status, body, a Set-Cookie and an existing Vary', async () => {
    const original = new Response('{"connected":false}', { status: 201, headers: { vary: 'Accept-Encoding' } });
    original.headers.append('set-cookie', 'a=1; Path=/');
    const response = withDashboardCors(request(DASHBOARD_ORIGIN), original, PRODUCTION);
    expect(response.status).toBe(201);
    expect(await response.text()).toBe('{"connected":false}');
    expect(response.headers.get('set-cookie')).toBe('a=1; Path=/');
    expect(response.headers.get('vary')).toBe('Accept-Encoding, Origin');
  });

  it('answers a preflight from the dashboard, and gives nothing to another origin or a non-preflight', () => {
    const preflight = dashboardPreflight(request(DASHBOARD_ORIGIN, 'OPTIONS'), PRODUCTION, 'POST, OPTIONS');
    expect(preflight?.status).toBe(204);
    expect(preflight?.headers.get('access-control-allow-origin')).toBe(DASHBOARD_ORIGIN);
    expect(preflight?.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight?.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect(preflight?.headers.get('access-control-allow-headers')).toBe('Content-Type, Accept');
    expect(preflight?.headers.get('vary')).toBe('Origin');

    expect(dashboardPreflight(request('https://evil.example', 'OPTIONS'), PRODUCTION, 'POST')).toBeNull();
    expect(dashboardPreflight(request(null, 'OPTIONS'), PRODUCTION, 'POST')).toBeNull();
    expect(dashboardPreflight(request(DASHBOARD_ORIGIN, 'GET'), PRODUCTION, 'POST')).toBeNull();
  });

  it('matches the origin exactly', () => {
    expect(allowedDashboardOrigin(`${DASHBOARD_ORIGIN}/`, PRODUCTION)).toBeNull();
    expect(allowedDashboardOrigin(DASHBOARD_ORIGIN.toUpperCase(), PRODUCTION)).toBeNull();
    expect(allowedDashboardOrigin(DASHBOARD_ORIGIN, PRODUCTION)).toBe(DASHBOARD_ORIGIN);
  });
});
