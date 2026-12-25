import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { MAINTENANCE_INTERVAL_MS, startMaintenance } from '../src/oauth/maintenance';
import { pkce, withHarness } from './helpers/oauth-harness';

/**
 * Anyone can register a client, so registrations that nobody goes on to use must not pile up for the ninety days a
 * registration would otherwise last: a flood of them could fill the store and keep the real person from signing in.
 * A registration with no sign-in behind it is removed after a day; one that has a sign-in behind it stays as long as
 * the sign-in does.
 */

afterEach(() => setSystemTime());

const HOUR = 3600 * 1000;

describe('what maintenance removes', () => {
  it('registrations that nobody used for a day, and only those', () =>
    withHarness(async (h) => {
      const used = await h.connect();
      const old = await h.register();
      setSystemTime(new Date(Date.now() + 23 * HOUR));
      const young = await h.register();

      setSystemTime(new Date(Date.now() + 2 * HOUR));
      const result = await h.authenticator.maintain();
      expect(result.unusedClients).toBe(1);

      expect(await h.oauthStore.get(`client:${old.clientId}`)).toBeNull();
      expect(await h.oauthStore.get(`client:${young.clientId}`)).not.toBeNull();
      expect(await h.oauthStore.get(`client:${used.clientId}`)).not.toBeNull();
    }));

  it('leaves a connection that is in use working', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      setSystemTime(new Date(Date.now() + 25 * HOUR));
      await h.authenticator.maintain();
      const renewed = await h.refresh(clientId, tokens.refresh);
      expect(renewed.status).toBe(200);
      expect((await h.mcp(renewed.access)).status).toBe(200);
    }));

  it('leaves nothing of a flood of registrations, and does not touch what was there before it', () =>
    withHarness(async (h) => {
      const connected = await h.connect();
      const before = h.oauthStore.size;
      for (let i = 0; i < 9; i += 1) expect((await h.register()).status).toBe(201);
      expect(h.oauthStore.size).toBe(before + 9);

      setSystemTime(new Date(Date.now() + 25 * HOUR));
      const result = await h.authenticator.maintain();
      expect(result.unusedClients).toBe(9);
      expect(await h.oauthStore.get(`client:${connected.clientId}`)).not.toBeNull();
    }));

  it('treats a registration whose sign-in was refused as one nobody used', () =>
    withHarness(async (h) => {
      const { clientId } = await h.register();
      const refused = await h.signIn({
        clientId,
        pkce: pkce(),
        account: { sub: '9', email: 'someone.else@example.com' },
      });
      expect(refused.code).toBeNull();
      setSystemTime(new Date(Date.now() + 25 * HOUR));
      expect((await h.authenticator.maintain()).unusedClients).toBe(1);
    }));

  it('clears out what has expired', () =>
    withHarness(async (h) => {
      const { clientId } = await h.register();
      await h.send(`/authorize?${h.authorizeQuery(clientId, pkce().challenge)}`);
      setSystemTime(new Date(Date.now() + HOUR));
      const result = await h.authenticator.maintain();
      expect(result.expired).toBeGreaterThanOrEqual(1);
    }));

  it('does nothing, and says so, when there is nothing to do', () =>
    withHarness(async (h) => {
      expect(await h.authenticator.maintain()).toEqual({ expired: 0, unusedClients: 0 });
    }));
});

describe('keeping at it', () => {
  it('runs once at the start, then at the interval, never two at a time, and stops when told', async () => {
    let started = 0;
    let running = 0;
    let overlapped = false;
    const logs: string[] = [];
    const maintenance = startMaintenance(
      async () => {
        started += 1;
        running += 1;
        if (running > 1) overlapped = true;
        await new Promise((resolve) => setTimeout(resolve, 25));
        running -= 1;
        return { expired: 2, unusedClients: 1 };
      },
      { intervalMs: 10, log: (message) => logs.push(message) },
    );
    await maintenance.first;
    expect(started).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    maintenance.stop();
    const stopped = started;
    expect(stopped).toBeGreaterThan(1);
    expect(overlapped).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(started).toBe(stopped);
    expect(logs[0]).toContain('2 expired');
    expect(logs[0]).toContain('1 unused');
  });

  it('says nothing when there was nothing to remove', async () => {
    const logs: string[] = [];
    const maintenance = startMaintenance(async () => ({ expired: 0, unusedClients: 0 }), {
      intervalMs: 1000,
      log: (message) => logs.push(message),
    });
    await maintenance.first;
    maintenance.stop();
    expect(logs).toEqual([]);
  });

  it('names a failure and goes on, without putting what was in it in the log', async () => {
    const logs: string[] = [];
    let calls = 0;
    const maintenance = startMaintenance(
      async () => {
        calls += 1;
        throw new RangeError('secret detail that must not be logged');
      },
      { intervalMs: 10, log: (message) => logs.push(message) },
    );
    await maintenance.first;
    await new Promise((resolve) => setTimeout(resolve, 50));
    maintenance.stop();
    expect(calls).toBeGreaterThan(1);
    expect(logs[0]).toContain('RangeError');
    expect(logs.join('\n')).not.toContain('secret detail');
  });

  it('runs every five minutes unless told otherwise', () => {
    expect(MAINTENANCE_INTERVAL_MS).toBe(5 * 60 * 1000);
  });
});
