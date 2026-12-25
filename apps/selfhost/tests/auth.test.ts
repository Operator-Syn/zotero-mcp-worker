import { describe, expect, it } from 'bun:test';
import { bearerAuthenticator, MAX_TOKEN_LENGTH, secretsMatch } from '../src/auth';
import { MAX_TOKEN_LENGTH as CONFIG_MAX_TOKEN_LENGTH } from '../src/config';
import { TOKEN } from './helpers';

const ask = (headers: Record<string, string>) =>
  bearerAuthenticator(TOKEN).authenticate(new Request('http://localhost/mcp', { headers }));

describe('bearerAuthenticator', () => {
  it('accepts the token in Authorization: Bearer', async () => {
    expect(await ask({ authorization: `Bearer ${TOKEN}` })).toEqual({ allowed: true });
    expect(await ask({ authorization: `bearer   ${TOKEN}  ` })).toEqual({ allowed: true });
  });

  it.each([
    ['no header', {}],
    ['an empty bearer', { authorization: 'Bearer ' }],
    ['the wrong token', { authorization: `Bearer ${TOKEN.slice(0, -1)}0` }],
    ['a prefix of the token', { authorization: `Bearer ${TOKEN.slice(0, 40)}` }],
    ['the token with a suffix', { authorization: `Bearer ${TOKEN}x` }],
    ['another scheme', { authorization: `Basic ${TOKEN}` }],
    ['the token in x-api-key', { 'x-api-key': TOKEN }],
    ['the token in x-auth-token', { 'x-auth-token': TOKEN }],
    ['an enormous credential', { authorization: `Bearer ${'a'.repeat(100_000)}` }],
  ])('refuses %s with one generic challenge', async (_name, headers) => {
    const decision = await ask(headers as Record<string, string>);
    expect(decision).toEqual({ allowed: false, challenge: 'Bearer realm="eisora"' });
  });

  it('accepts a token of exactly the shared maximum length and refuses one character more', async () => {
    expect(MAX_TOKEN_LENGTH).toBe(CONFIG_MAX_TOKEN_LENGTH);
    const longest = '0123456789abcdef'.repeat(MAX_TOKEN_LENGTH / 16);
    expect(
      (
        await bearerAuthenticator(longest).authenticate(
          new Request('http://localhost/mcp', { headers: { authorization: `Bearer ${longest}` } }),
        )
      ).allowed,
    ).toBe(true);
    const longer = `${longest}x`;
    expect(
      (
        await bearerAuthenticator(longer).authenticate(
          new Request('http://localhost/mcp', { headers: { authorization: `Bearer ${longer}` } }),
        )
      ).allowed,
    ).toBe(false);
  });

  it('refuses the token in the query string', async () => {
    const decision = await bearerAuthenticator(TOKEN).authenticate(new Request(`http://localhost/mcp?token=${TOKEN}`));
    expect(decision.allowed).toBe(false);
  });
});

describe('secretsMatch', () => {
  it('compares by digest, so lengths differ without error', () => {
    expect(secretsMatch('a', 'a')).toBe(true);
    expect(secretsMatch('a', 'ab')).toBe(false);
    expect(secretsMatch('', TOKEN)).toBe(false);
  });
});
