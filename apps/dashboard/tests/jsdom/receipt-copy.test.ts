import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The address a donation receipt tells a donor to write to is a copy of the landing page's, and a copy
 * drifts unless something reads both files (issue #137).
 *
 * `apps/mcp` cannot hold this test: its pool runs in workerd, with no `node:fs` and no cross-workspace
 * `?raw` import, and the Worker imports nothing from `apps/landing`. This app already reads other
 * workspaces' sources, as `suspension-copy.test.ts` does for the suspension sentence.
 */

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const legal = readFileSync(here('../../../landing/src/content/legal.ts'), 'utf8');
const template = readFileSync(here('../../../../packages/core/src/mail-templates/receipt.ts'), 'utf8');

function publishedAddresses(): string[] {
  const match = /export const CONTACT_EMAILS: readonly string\[\] = \[([^\]]*)\]/u.exec(legal);
  expect(match).not.toBeNull();
  return (match?.[1] ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^'|'$/gu, ''))
    .filter((entry) => entry !== '');
}

function receiptAddress(): string {
  const match = /export const RECEIPT_REPLY_ADDRESS = '([^']*)'/u.exec(template);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

describe('the donation receipt’s reply address, read against both files', () => {
  it('is the landing page’s first contact address, not an address typed only in the Worker', () => {
    const addresses = publishedAddresses();
    expect(addresses.length).toBeGreaterThan(0);
    expect(receiptAddress()).toBe(addresses[0]);
  });
});
