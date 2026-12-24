// Mark the claimed send as sent in the Worker's durable state after Gmail accepted the message. One
// retry absorbs a transient Worker failure; if the mark still fails the email is already out, so the
// node reports marked: false and the workflow logs it and still answers 200 (a retry would risk a
// duplicate mail). The node never throws.
const source = $('Fetch Donation Code').first().json;
const delivery = source.delivery;
const attempt = source.attempt;
const url = $env.KOFI_010_EMAIL_SENT_URL;
const token = $env.KOFI_010_CODE_TOKEN;
let status = 0;
let body = null;
let error = null;

for (let tries = 0; tries < 2; tries += 1) {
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
    if (status === 200) break;
    error = `HTTP ${status}`;
  } catch (failure) {
    error = String(failure?.message ?? failure).slice(0, 500);
  }
}

const marked = status === 200 && body !== null && typeof body === 'object' && body.marked === true;
if (!marked) {
  error = error ?? `HTTP ${status}`;
  console.error(`mark email sent for ${delivery.kofiTransactionId} failed: ${error}`);
}

return [{ json: { delivery, attempt, marked, markStatus: status, markError: marked ? null : error } }];
