import { describe, expect, it } from 'bun:test';
import { passesHostAndOrigin } from '../src/guard';

const allowed = ['localhost', '127.0.0.1', '[::1]', 'mcp.example.com'];
const request = (headers: Record<string, string>) =>
  new Request('http://localhost:8765/mcp', { method: 'POST', headers });

describe('Host', () => {
  it.each(['localhost', 'localhost:8765', '127.0.0.1:8765', '[::1]:8765', 'MCP.example.com', 'mcp.example.com:443'])(
    'allows %s',
    (host) => expect(passesHostAndOrigin(request({ host }), allowed)).toBe(true),
  );

  it.each([
    'evil.example',
    'localhost.evil.example',
    '127.0.0.1.evil.example',
    'mcp.example.com.evil.example',
    '',
    'a b',
    'localhost/x',
    'user@localhost',
  ])('refuses %p (the DNS-rebinding shape)', (host) =>
    expect(passesHostAndOrigin(request({ host }), allowed)).toBe(false),
  );

  it('refuses a request with no Host at all', () => {
    expect(passesHostAndOrigin(request({}), allowed)).toBe(false);
  });
});

describe('Origin', () => {
  it('lets a caller that sends none through (every non-browser client)', () => {
    expect(passesHostAndOrigin(request({ host: 'localhost:8765' }), allowed)).toBe(true);
  });

  it('allows the same host the request was addressed to', () => {
    expect(passesHostAndOrigin(request({ host: 'localhost:8765', origin: 'http://localhost:8765' }), allowed)).toBe(
      true,
    );
    expect(passesHostAndOrigin(request({ host: 'mcp.example.com', origin: 'https://mcp.example.com' }), allowed)).toBe(
      true,
    );
  });

  it.each([
    ['a foreign site', 'http://evil.example'],
    ['a rebinding page on the right host but another port', 'http://localhost:9999'],
    ['the literal null', 'null'],
    ['a non-http scheme', 'chrome-extension://abc'],
    ['garbage', 'not a url'],
  ])('refuses %s', (_name, origin) => {
    expect(passesHostAndOrigin(request({ host: 'localhost:8765', origin }), allowed)).toBe(false);
  });

  it('refuses an Origin for a host that is not the Host, even if both are allowed', () => {
    expect(passesHostAndOrigin(request({ host: 'localhost:8765', origin: 'https://mcp.example.com' }), allowed)).toBe(
      false,
    );
  });
});
