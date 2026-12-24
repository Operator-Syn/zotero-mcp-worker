// Fetch the redeemable code the Worker derived for this Ko-fi payment so the email can carry it. The
// Worker holds the HMAC key and stores only the code's hash; this node sees the plaintext once for the
// mail. A 5xx is retried once inside this node; if the code still cannot be fetched the mail is sent
// without the code paragraph (a recorded donation never loses its email) and the failure is logged so it
// appears in the n8n execution log.
const delivery = $input.first().json.delivery;
const url = $env.KOFI_010_CODE_URL;
const token = $env.KOFI_010_CODE_TOKEN;
let code = null;
let attempts = 0;
let lastFailure = null;

while (attempts < 2 && code === null) {
  attempts += 1;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kofi_transaction_id: delivery.kofiTransactionId }),
    });
    if (response.ok) {
      let body = null;
      try {
        body = await response.json();
      } catch (error) {
        lastFailure = error;
      }
      if (body && typeof body.code === 'string' && body.code.length > 0) {
        code = body.code;
      } else {
        lastFailure = `HTTP ${response.status} without a code`;
      }
      break;
    }
    lastFailure = `HTTP ${response.status}`;
    if (response.status >= 500 && attempts < 2) {
      continue;
    }
    break;
  } catch (error) {
    lastFailure = error;
    console.error(`donation code fetch for ${delivery.kofiTransactionId} failed: ${error?.message ?? error}`);
    break;
  }
}

if (code === null) {
  console.error(
    `donation code unavailable for ${delivery.kofiTransactionId} (${lastFailure}); sending the claim email without it`,
  );
}

return [{ json: { delivery, code } }];
