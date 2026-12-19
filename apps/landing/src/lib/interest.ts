export type InterestResult =
  | { readonly status: 'invalid'; readonly message: string }
  | { readonly status: 'not-connected' }
  | { readonly status: 'sent' }
  | { readonly status: 'failed'; readonly message: string };

export type Sender = (url: string, init: RequestInit) => Promise<Response>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isEmail(value: string): boolean {
  return EMAIL.test(value.trim());
}

/**
 * File an address on the interest list. With no endpoint configured the result is `not-connected` and the
 * sender is never called: a form that reports success for a list that does not exist is a false claim.
 */
export async function submitInterest(
  email: string,
  action: string | null,
  send: Sender = (url, init) => fetch(url, init),
): Promise<InterestResult> {
  const address = email.trim();
  if (!isEmail(address)) return { status: 'invalid', message: 'That does not look like an email address.' };
  if (action === null) return { status: 'not-connected' };

  try {
    const response = await send(action, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: address }),
    });
    return response.ok
      ? { status: 'sent' }
      : { status: 'failed', message: `The list answered ${response.status}. Nothing was saved.` };
  } catch {
    return { status: 'failed', message: 'Could not reach the list. Nothing was saved.' };
  }
}
