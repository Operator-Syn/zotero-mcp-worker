// Claim the one send of the donor's claim email before Gmail is called. The Worker owns the
// kofi_transaction_id mutex and the durable email state (kofi_donations.email_status, migration 0026):
// a granted claim means this execution may send; a replay after a sent email or a concurrent
// in-flight send is refused here so two Ko-fi retries cannot both mail the donor. A granted claim
// also returns the stored recipient and amount from the Worker's kofi_donations row (issue #391);
// this workflow renders and sends to those values only, never the replayed delivery's fields. The
// node never throws: a transport or Worker failure becomes claim 'error', which the workflow answers
// with a 5xx so Ko-fi retries.
const input = $input.first().json;
const delivery = input.delivery;
const url = $env.KOFI_010_EMAIL_CLAIM_URL;
const token = $env.KOFI_010_CODE_TOKEN;
let status = 0;
let body = null;
let error = null;
let claim = 'error';
let attempt = null;
let recipient = null;
let amount = null;

try {
  const response = await helpers.httpRequest({
    url,
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ kofi_transaction_id: delivery.kofiTransactionId }),
    returnFullResponse: true,
    ignoreHttpStatusErrors: true,
  });
  status = response.statusCode;
  body = response.body ?? null;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      // a non-JSON body stays as text; the claim stays 'error' below
    }
  }
} catch (failure) {
  error = String(failure?.message ?? failure).slice(0, 500);
  console.error(`claim email for ${delivery.kofiTransactionId} failed: ${error}`);
}

if (status === 200 && body !== null && typeof body === 'object') {
  if (body.send === true && Number.isInteger(body.attempt)) {
    if (
      typeof body.recipient === 'string' &&
      body.recipient !== '' &&
      typeof body.amount === 'string' &&
      body.amount !== ''
    ) {
      claim = 'granted';
      attempt = body.attempt;
      recipient = body.recipient;
      amount = body.amount;
    } else {
      error = 'claim answer without the stored recipient and amount';
    }
  } else if (
    body.send === false &&
    (body.state === 'sent' || body.state === 'in_progress' || body.state === 'not_claimable')
  ) {
    claim = body.state;
  }
}
if (claim === 'error') {
  error = error ?? `HTTP ${status}`;
  console.error(`claim email for ${delivery.kofiTransactionId} did not answer: ${error}`);
}

return [{ json: { ...input, claim, attempt, recipient, amount, claimStatus: status, claimError: error } }];
