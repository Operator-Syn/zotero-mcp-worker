/**
 * The shared layer. Both Workers import this package's TypeScript source
 * directly; there is no build step and no `dist`.
 *
 * Every module here is request-time logic, not an app: crypto holds the
 * credential AAD binding, tenants owns the prepared D1 statements, audit
 * records tenant-level actions from a fixed vocabulary, admissions is the
 * operator's beta allow-list, and reach decides a selector only against the
 * key's reachable set.
 */

export type { ReachAccess, ReachGroup, ReachInput, ReachPermissions, ReachResult, ReachTarget } from '@zmcp/mcp-core';
export { RETENTION_DAYS, RETENTION_MS, resolveReach } from '@zmcp/mcp-core';
export * from './account-deletion';
export * from './accounts';
export * from './admissions';
export * from './audit';
export * from './crypto';
export * from './dashboard';
export * from './donation-codes';
export * from './donations';
export * from './email-consent';
export * from './email-log';
export * from './filelinks';
export * from './kofi-donations';
export * from './mail';
export { longDate } from './mail-templates/policy-updated';
export * from './notices';
export * from './tenants';
