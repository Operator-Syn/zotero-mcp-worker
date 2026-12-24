// Post the exact form body to the Worker so it records the payment: the Worker's token check,
// mutex (one row per kofi_transaction_id) and classification stay the only authority. Its 200
// carries `outcome` and `created`, which is how this workflow knows whether to email the donor.
const delivery = $input.first().json;
const response = await fetch($env.KOFI_010_WORKER_URL, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: delivery.formBody,
});
let body = null;
try {
  body = await response.json();
} catch {
  body = null;
}
return [{ json: { status: response.status, body, delivery } }];
