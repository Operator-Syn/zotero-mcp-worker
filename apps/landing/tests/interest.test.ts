import { describe, expect, it, vi } from 'vitest';
import { INTEREST_LIST_ACTION } from '~/content/site';
import { isEmail, type Sender, submitInterest } from '~/lib/interest';

describe('submitInterest', () => {
  it('is not wired to a list today, and says so instead of reporting success', async () => {
    expect(INTEREST_LIST_ACTION).toBeNull();
    const send = vi.fn<Sender>();
    expect(await submitInterest('ada@example.org', INTEREST_LIST_ACTION, send)).toEqual({ status: 'not-connected' });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a malformed address before it looks at the endpoint', async () => {
    const send = vi.fn<Sender>();
    for (const email of ['', 'ada', 'ada@', '@example.org', 'ada@example', 'a b@example.org']) {
      expect(await submitInterest(email, 'https://list.example/join', send)).toMatchObject({ status: 'invalid' });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('posts the trimmed address once an endpoint exists', async () => {
    const send = vi.fn<Sender>().mockResolvedValue(new Response(null, { status: 204 }));
    expect(await submitInterest('  ada@example.org ', 'https://list.example/join', send)).toEqual({ status: 'sent' });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1].body).toBe(JSON.stringify({ email: 'ada@example.org' }));
  });

  it('reports a refusal and a network failure as failures, not as sent', async () => {
    const refused = vi.fn<Sender>().mockResolvedValue(new Response(null, { status: 500 }));
    expect(await submitInterest('ada@example.org', 'https://list.example/join', refused)).toMatchObject({
      status: 'failed',
    });
    const down = vi.fn<Sender>().mockRejectedValue(new TypeError('offline'));
    expect(await submitInterest('ada@example.org', 'https://list.example/join', down)).toMatchObject({
      status: 'failed',
    });
  });

  it('isEmail ignores surrounding whitespace', () => {
    expect(isEmail(' ada@example.org ')).toBe(true);
  });
});
