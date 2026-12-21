import { describe, expect, it } from 'vitest';
import { SUSPENDED_DEFAULT_REASON } from '../src/connect';

/**
 * The sentence a suspended tenant reads when the operator left no note (issue #149).
 *
 * The route's behaviour is held by `connect.test.ts`. This file holds the sentence itself, because its
 * predecessor promised a reply to an invitation email and the deployment has no mailer (M7, #133–#138):
 * it sent a person to look for a message that was never sent, which is the same defect class as the
 * retired *"We will email you when it is."* waiting page (#30).
 *
 * The address in it is a copy of `apps/landing`'s first contact address, because this Worker imports
 * nothing from that app. The test that reads both files cannot run here (workerd has no `node:fs`, and a
 * cross-workspace `?raw` import does not resolve), so it lives in
 * `apps/dashboard/tests/jsdom/suspension-copy.test.ts`, which already reads other workspaces' sources.
 */

describe('the default suspension sentence', () => {
  it('names an address to write to', () => {
    expect(SUSPENDED_DEFAULT_REASON).toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/iu);
  });

  it('sends nobody to an email that was never sent', () => {
    expect(SUSPENDED_DEFAULT_REASON).not.toMatch(/invitation email/iu);
    expect(SUSPENDED_DEFAULT_REASON).not.toMatch(/we will email/iu);
    expect(SUSPENDED_DEFAULT_REASON).not.toMatch(/check your inbox/iu);
  });

  it('says the access is paused rather than gone, because the key is still stored', () => {
    expect(SUSPENDED_DEFAULT_REASON).toMatch(/paused/iu);
  });
});
