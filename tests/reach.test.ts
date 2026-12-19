import { describe, expect, it } from 'vitest';
import { type ReachAccess, type ReachGroup, type ReachResult, resolveReach } from '../src/reach';

/**
 * The isolation case table from `.work/multitenant/plans/m1-plan.md` section 2,
 * rows 1-8 and 19. One test per row, named after the row number. The module is
 * pure: it takes the key's reachable set as an argument, so no fixture here
 * consults env, fetch or a deployment default.
 */

const DENY_PREFIX = 'Library not available to this account. Libraries you can use:';
const OWN = '100';

const accessOwnAnd111: ReachAccess = {
  user: { library: true },
  groups: { '111': { library: true } },
};

const groupsOwnAnd111: ReachGroup[] = [{ id: '111', name: 'Lab' }];

function errorOf(result: ReachResult): string {
  if (result.ok) throw new Error(`expected a refusal, got ${result.target.type} ${result.target.id}`);
  return result.error;
}

function targetOf(result: ReachResult): { type: 'user' | 'group'; id: string; name?: string } {
  if (!result.ok) throw new Error(`expected a target, got: ${result.error}`);
  return result.target;
}

function expectOwn(result: ReachResult): void {
  expect(targetOf(result)).toEqual({ type: 'user', id: OWN });
}

describe('resolveReach: isolation case table', () => {
  it('case 1: a group id the key cannot reach is refused and never named', () => {
    const error = errorOf(
      resolveReach({ userID: OWN, access: accessOwnAnd111, groups: groupsOwnAnd111, selector: '999' }),
    );
    expect(error).toBe(`${DENY_PREFIX} user ${OWN}; group 111 "Lab"`);
    expect(error).not.toContain('999');
  });

  it("case 2: another user's personal library is refused in every selector shape", () => {
    const baseline = errorOf(
      resolveReach({ userID: OWN, access: accessOwnAnd111, groups: groupsOwnAnd111, selector: '999' }),
    );
    for (const selector of ['222', 'user:222', '/users/222', 'users/222']) {
      expect(errorOf(resolveReach({ userID: OWN, access: accessOwnAnd111, groups: groupsOwnAnd111, selector }))).toBe(
        baseline,
      );
    }
  });

  it('case 3: a group name matching nothing is refused and lists only reachable libraries', () => {
    const error = errorOf(
      resolveReach({ userID: OWN, access: accessOwnAnd111, groups: groupsOwnAnd111, selector: 'No Such Group' }),
    );
    expect(error).toBe(`${DENY_PREFIX} user ${OWN}; group 111 "Lab"`);
    expect(error).toContain(`user ${OWN}`);
    expect(error).toContain('group 111 "Lab"');
    expect(error).not.toContain('Other');
  });

  it('case 4: a membership group the key cannot reach is denied with the same bytes as a missing name', () => {
    const missing = errorOf(
      resolveReach({
        userID: OWN,
        access: accessOwnAnd111,
        groups: [{ id: '111', name: 'Main' }],
        selector: 'No Such Group',
      }),
    );
    const unreachable = errorOf(
      resolveReach({
        userID: OWN,
        access: accessOwnAnd111,
        groups: [
          { id: '111', name: 'Main' },
          { id: '444', name: 'Lab' },
        ],
        selector: 'Lab',
      }),
    );
    expect(unreachable).toBe(missing);
    expect(unreachable).not.toContain('444');
  });

  it('case 5: a real numeric group id owned by someone else is refused like a made-up one', () => {
    const madeUp = errorOf(
      resolveReach({ userID: OWN, access: accessOwnAnd111, groups: groupsOwnAnd111, selector: '999' }),
    );
    const foreign = errorOf(
      resolveReach({ userID: OWN, access: accessOwnAnd111, groups: groupsOwnAnd111, selector: '555' }),
    );
    expect(foreign).toBe(madeUp);
  });

  it('case 6: an omitted selector resolves to the account own library, never to a default', () => {
    const base = { userID: OWN, access: accessOwnAnd111, groups: groupsOwnAnd111 };
    expectOwn(resolveReach(base));
    expectOwn(resolveReach({ ...base, selector: undefined }));
    expectOwn(resolveReach({ ...base, selector: null }));
    expectOwn(resolveReach({ ...base, selector: '' }));
  });

  it('case 7: a key with empty access.groups reaches its own library but no group', () => {
    const access: ReachAccess = { user: { library: true } };
    const groups: ReachGroup[] = [{ id: '111', name: 'Lab' }];
    expectOwn(resolveReach({ userID: OWN, access, groups, selector: 'me' }));

    const byId = errorOf(resolveReach({ userID: OWN, access, groups, selector: '111' }));
    const byName = errorOf(resolveReach({ userID: OWN, access, groups, selector: 'Lab' }));
    expect(byId).toBe(`${DENY_PREFIX} user ${OWN}`);
    expect(byName).toBe(byId);
  });

  it('case 8: groups.all with library:false denies the group while the own library still works', () => {
    const access: ReachAccess = { user: { library: true }, groups: { all: { library: false } } };
    const groups: ReachGroup[] = [{ id: '111', name: 'Lab' }];
    expectOwn(resolveReach({ userID: OWN, access, groups, selector: 'user' }));

    const byId = errorOf(resolveReach({ userID: OWN, access, groups, selector: '111' }));
    const byName = errorOf(resolveReach({ userID: OWN, access, groups, selector: 'Lab' }));
    expect(byId).toBe(`${DENY_PREFIX} user ${OWN}`);
    expect(byName).toBe(byId);
  });

  it('case 19: selector shapes follow trim, exact id match and a reachable-only name set', () => {
    const access: ReachAccess = {
      user: { library: true },
      groups: { '111': { library: true }, '222': { library: true }, '333': { library: true } },
    };
    const groups: ReachGroup[] = [
      { id: '111', name: 'Alpha Lab' },
      { id: '222', name: 'Beta Lab' },
      { id: '333', name: 'Other' },
      { id: '444', name: 'Gamma Lab' },
    ];
    const input = { userID: OWN, access, groups };

    for (const selector of ['', '   ', '0', 'me', 'user', 'mine']) {
      expectOwn(resolveReach({ ...input, selector }));
    }

    expect(targetOf(resolveReach({ ...input, selector: '111 ' }))).toEqual({
      type: 'group',
      id: '111',
      name: 'Alpha Lab',
    });
    expect(targetOf(resolveReach({ ...input, selector: 'alpha lab' }))).toEqual({
      type: 'group',
      id: '111',
      name: 'Alpha Lab',
    });

    const baseline = `${DENY_PREFIX} user ${OWN}; group 111 "Alpha Lab"; group 222 "Beta Lab"; group 333 "Other"`;
    for (const selector of ['0111', '١١١', '1e3', '111/items', '../groups/999', 'x'.repeat(10_000)]) {
      expect(errorOf(resolveReach({ ...input, selector }))).toBe(baseline);
    }

    const ambiguous = errorOf(resolveReach({ ...input, selector: 'lab' }));
    expect(ambiguous).toContain('Library "lab" is ambiguous (matches "Alpha Lab", "Beta Lab")');
    expect(ambiguous).toContain('group 111 "Alpha Lab"');
    expect(ambiguous).toContain('group 222 "Beta Lab"');
    expect(ambiguous).not.toContain('Gamma Lab');
    expect(ambiguous).not.toContain('444');
  });
});
