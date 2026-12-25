// Post the exact form body to the Worker so it records the payment: the Worker's token check,
// mutex (one row per kofi_transaction_id) and classification stay the only authority. Its 200
// carries `outcome` and `created`, which is how this workflow knows whether to email the donor.
const delivery = $input.first().json;
// n8n 2.44's Code-node sandbox has no fetch; helpers.httpRequest is the RPC it exposes.
let response;
try {
  response = await helpers.httpRequest({
    url: $env.KOFI_010_WORKER_URL,
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: delivery.formBody,
    returnFullResponse: true,
    ignoreHttpStatusErrors: true,
  });
} catch (error) {
  const message = String(error?.message ?? error).slice(0, 500);
  console.error(`forward to the Worker failed: ${message}`);
  return [{ json: { status: 0, body: null, delivery, forwardError: message } }];
}
let body = response.body ?? null;
if (typeof body === 'string') {
  try {
    body = JSON.parse(body);
  } catch {
    // a non-JSON body stays as text; the Workflow Accepted? branch only reads status and fields
  }
}
return [{ json: { status: response.statusCode, body, delivery } }];
