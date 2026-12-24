// Mark the claimed send as failed in the Worker's durable state so the next Ko-fi retry can claim the
// unsent email again. The Gmail error is passed through for the log row; the node never throws.
const gmail = $input.first().json;
const source = $('Fetch Donation Code').first().json;
const delivery = source.delivery;
const attempt = source.attempt;
const gmailError = String(
  typeof gmail.error === 'string'
    ? gmail.error
    : (gmail.error?.message ?? gmail.error?.description ?? gmail.message ?? gmail.description ?? 'gmail send failed'),
).slice(0, 500);
const url = $env.KOFI_010_EMAIL_FAILED_URL;
const token = $env.KOFI_010_CODE_TOKEN;
let status = 0;
let body = null;
let error = null;

try {
  const response = await helpers.httpRequest({
    url,
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ kofi_transaction_id: delivery.kofiTransactionId, attempt }),
    returnFullResponse: true,
    ignoreHttpStatusErrors: true,
  });
  status = response.statusCode;
  body = response.body ?? null;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      // a non-JSON body stays as text; marked stays false below
    }
  }
} catch (failure) {
  error = String(failure?.message ?? failure).slice(0, 500);
}

const marked = status === 200 && body !== null && typeof body === 'object' && body.marked === true;
if (!marked) {
  error = error ?? `HTTP ${status}`;
  console.error(`mark email failed for ${delivery.kofiTransactionId} failed: ${error}`);
}

return [
  {
    json: {
      delivery,
      attempt,
      marked,
      markStatus: status,
      markError: marked ? null : error,
      gmailError,
    },
  },
];
