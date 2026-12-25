// Fetch the redeemable code the Worker derived for this Ko-fi payment so the email can carry it. The
// Worker holds the HMAC key and stores only the code's hash; this node sees the plaintext once for the
// mail. The stored recipient and amount the claim returned (issue #391) travel with the item so the
// render and send nodes never read them from the replay's delivery fields. A 5xx is retried once
// inside this node; if the code still cannot be fetched the mail is sent without the code paragraph
// (a recorded donation never loses its email) and the failure is logged so it appears in the n8n
// execution log.
const input = $input.first().json;
const delivery = input.delivery;
const attempt = input.attempt ?? null;
const recipient = input.recipient ?? null;
const amount = input.amount ?? null;
const url = $env.KOFI_010_CODE_URL;
const token = $env.KOFI_010_CODE_TOKEN;
let code = null;
let attempts = 0;
let lastFailure = null;

while (attempts < 2 && code === null) {
  attempts += 1;
  // n8n 2.44's Code-node sandbox has no fetch; helpers.httpRequest is the RPC it exposes.
  let status;
  let body;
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
      } catch (error) {
        lastFailure = String(error?.message ?? error).slice(0, 500);
      }
    }
  } catch (error) {
    lastFailure = String(error?.message ?? error).slice(0, 500);
    console.error(`donation code fetch for ${delivery.kofiTransactionId} failed: ${lastFailure}`);
    break;
  }
  if (status === 200) {
    if (body && typeof body.code === 'string' && body.code.length > 0) {
      code = body.code;
    } else if (lastFailure === null) {
      lastFailure = 'HTTP 200 without a code';
    }
    break;
  }
  lastFailure = `HTTP ${status}`;
  if (status >= 500 && attempts < 2) {
    continue;
  }
  break;
}

const codeError = code === null ? String(lastFailure ?? 'unknown').slice(0, 500) : null;
if (code === null) {
  console.error(
    `donation code unavailable for ${delivery.kofiTransactionId} (${codeError}); sending the claim email without it`,
  );
}

return [{ json: { delivery, attempt, recipient, amount, code, codeStatus: code === null ? 'unavailable' : 'ok', codeError, attempts } }];
