/**
 * Account deletion on the MCP Worker: revoke every connected agent and browser session, and the cron sweep that
 * purges accounts whose seven-day grace period has ended (issue #324).
 *
 * The request route and the purge share the revocation order: OAuth grants are revoked through the authorization
 * Worker's provider API, every Connect session is ended in D1 and KV, and the pending marker is left behind. The purge
 * then removes the account's R2 copies before touching any row, so a bucket failure leaves the account due for the
 * next sweep with its data intact. The row batch in `@zmcp/core` anonymises the kept log, money and audit rows under
 * one placeholder and deletes the personal rows and the account last.
 */

import { AccountDeletionRepository, newAccountDeletionPlaceholder } from '@zmcp/core';
import { deleteTenantCopies, tenantNamespace } from '@zmcp/mcp-core';

/** The authorization Worker's RPCs this module uses. */
export interface AccountDeletionAuthBinding {
  revokeAccountGrants(accountId: number): Promise<number>;
  endAccountSessions(accountId: number): Promise<void>;
  clearAccountPending(accountId: number): Promise<void>;
}

/** How many due accounts one cron pass processes; the next pass picks up the rest. */
export const ACCOUNT_DELETION_PURGE_LIMIT = 25;

/**
 * Revoke every OAuth grant and end every Connect session for the account. Throws when either the authorization Worker
 * or its stores fail, so the caller can answer a retry and nothing is silently left connected.
 */
export async function revokeConnectedAccess(env: Env, accountId: number): Promise<void> {
  const auth = env.AUTH as unknown as AccountDeletionAuthBinding;
  await auth.revokeAccountGrants(accountId);
  await auth.endAccountSessions(accountId);
}

export interface AccountDeletionSweepResult {
  readonly purged: number;
  readonly failed: number;
}

/**
 * Purge every account whose deletion is due at `now`. Each account is independent: one failure is logged and leaves
 * that account due for the next pass without stopping the others. The sweep is idempotent because every statement
 * either matches what is still there or has nothing left to match.
 */
export async function purgeDueAccountDeletions(
  env: Env,
  now: number = Date.now(),
): Promise<AccountDeletionSweepResult> {
  const repository = new AccountDeletionRepository(env.DB);
  const due = await repository.dueAccounts(now, ACCOUNT_DELETION_PURGE_LIMIT);
  if (due.length === 0) return { purged: 0, failed: 0 };

  let purged = 0;
  let failed = 0;
  for (const account of due) {
    // 0. Claim the account before anything irreversible. The claim is atomic with a cancel: a cancel that landed after
    // the snapshot makes this return false and the account is left alone; a cancel after it is answered 409.
    let claimed = false;
    try {
      claimed = await repository.claimPurge(account.accountId, now);
    } catch (error) {
      failed += 1;
      console.error(`account deletion: account ${account.accountId} could not be claimed`, error);
      continue;
    }
    if (!claimed) continue;
    let rowsPurged = false;
    try {
      // 1. Revoke grants and browser sessions again, in case a sign-in inside the grace period created a new one.
      await revokeConnectedAccess(env, account.accountId);
      // 2. Remove every stored copy under the account's tenant prefixes. A failure throws here, before D1 changes.
      const tenantIds = await repository.tenantsForAccount(account.accountId);
      for (const tenantId of tenantIds) {
        await deleteTenantCopies(env, tenantNamespace(tenantId));
      }
      // 3-4. Anonymise kept rows and delete personal rows and the account in one D1 transaction, guarded on the claim.
      const placeholder = newAccountDeletionPlaceholder();
      await repository.purge(account.accountId, placeholder, account.email, now);
      rowsPurged = true;
      purged += 1;
      try {
        await (env.AUTH as unknown as AccountDeletionAuthBinding).clearAccountPending(account.accountId);
      } catch (error) {
        console.error('account deletion: could not clear the pending KV marker after purge', error);
      }
      console.log(`account deletion: purged account ${account.accountId} under ${placeholder}`);
    } catch (error) {
      failed += 1;
      console.error(`account deletion: account ${account.accountId} stayed due for the next sweep`, error);
    } finally {
      // A failure before the rows were purged hands the claim back so the next sweep (or a cancel) sees the account.
      if (!rowsPurged) {
        try {
          await repository.releasePurge(account.accountId, now);
        } catch (error) {
          console.error(`account deletion: could not release the purge claim on account ${account.accountId}`, error);
        }
      }
    }
  }
  return { purged, failed };
}
