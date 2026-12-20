import { describe, expect, it } from 'vitest';
import { renderConsentPage } from '../src/consent';

const base = {
  clientName: 'Test',
  redirectHost: 'client.example',
  email: 'a@b.c',
  scopes: ['zotero.read'],
  pending: 'p',
};

describe('consent page', () => {
  it('escapes every value that came from the client or the account', () => {
    const html = renderConsentPage({
      clientName: '<script>alert(1)</script>"\'',
      redirectHost: '"><img src=x onerror=alert(1)>',
      email: '<b>x</b>@y.z',
      scopes: ['<i>odd</i>'],
      pending: '"><script>',
    });
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<i>');
    expect(html).toContain('&#60;script&#62;');
  });

  it('loads nothing and runs nothing', () => {
    const html = renderConsentPage({ ...base, scopes: ['zotero.read', 'zotero.write'] });
    expect(html).not.toMatch(/<script|<link|<img|@import|url\(|\son[a-z]+=/i);
    expect(html).toContain('<style>');
  });

  it('keeps the form contract: pending plus an approve and a deny button to /authorize/consent', () => {
    const html = renderConsentPage(base);
    expect(html).toContain('method="post" action="/authorize/consent"');
    expect(html).toContain('name="pending" value="p"');
    expect(html).toMatch(/name="decision" value="approve">Allow</);
    expect(html).toMatch(/name="decision" value="deny">Deny</);
  });

  it('sets a write permission apart from a read one, in words and not only in colour', () => {
    const read = renderConsentPage(base);
    const write = renderConsentPage({ ...base, scopes: ['zotero.read', 'zotero.write'] });
    expect(read).not.toContain('Not read-only');
    expect(write).toContain('Make changes to your Zotero library');
    expect(write).toContain('Not read-only');
  });
});
