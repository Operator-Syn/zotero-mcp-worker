import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The address in the Worker's default suspension sentence is a copy of the landing page's, and a copy
 * drifts unless something reads both files (issue #149).
 *
 * `apps/mcp` cannot hold this test: its pool runs in workerd, with no `node:fs` and no cross-workspace
 * `?raw` import. This app already reads other workspaces' sources (`usage.test.tsx` reads core's
 * `notices.ts`, `theme.test.ts` reads the landing page's stylesheet), so the check lives here.
 *
 * The sentence matters because its predecessor — *"Reply to your invitation email and we will look at
 * it."* — sent a suspended person to look for a message the deployment never sent.
 */

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const legal = readFileSync(here('../../../landing/src/content/legal.ts'), 'utf8');
const worker = readFileSync(here('../../../../apps/mcp/src/connect.ts'), 'utf8');

function sentence(): string {
  // The literal is double-quoted in the source and contains an apostrophe, so the capture stops at the
  // closing double quote and not at the first quote of either kind.
  const match = /export const SUSPENDED_DEFAULT_REASON =\s*"([^"]*)"/u.exec(worker);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

function publishedAddresses(): string[] {
  const match = /export const CONTACT_EMAILS: readonly string\[\] = \[([^\]]*)\]/u.exec(legal);
  expect(match).not.toBeNull();
  return (match?.[1] ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^'|'$/gu, ''))
    .filter((entry) => entry !== '');
}

describe('the default suspension sentence, read against both files', () => {
  it('names the landing page’s first contact address, not an address typed only in the Worker', () => {
    const addresses = publishedAddresses();
    expect(addresses.length).toBeGreaterThan(0);
    expect(sentence()).toContain(addresses[0]);
  });

  it('promises no message, because there is no mailer to send one', () => {
    expect(sentence()).not.toMatch(/invitation email|we will email/iu);
  });
});
