// Ko-fi posts application/x-www-form-urlencoded with one `data` field holding JSON. n8n parses
// that into $json.body.data (a string). The raw payload is re-encoded exactly as Ko-fi sent it so
// the Worker receives the same fields (Ko-fi's test sample excepted, see below). The email's recipient and amount are read here too, and the
// facts the payload claims about itself (type, amount, currency, subscription flags) are read so
// the intake step can log them before anything downstream decides an outcome.
const body = $input.first().json.body;
const raw = typeof body?.data === 'string' ? body.data : null;
if (raw === null) return [{ json: { malformed: true, malformedReason: 'missing_data' } }];

let fields;
try {
  fields = JSON.parse(raw);
} catch {
  return [{ json: { malformed: true, malformedReason: 'invalid_json' } }];
}
if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
  return [{ json: { malformed: true, malformedReason: 'not_object' } }];
}

// Ko-fi's test buttons all send this one transaction id, so every press after the first would be a
// replay of the first. Each press gets its own id, built from its message id, which a Ko-fi retry
// keeps. Every other delivery is forwarded exactly as sent.
const testSample =
  fields.kofi_transaction_id === '00000000-1111-2222-3333-444444444444' &&
  typeof fields.message_id === 'string' &&
  fields.message_id !== '';
const transactionId = testSample ? `kofi-test-${fields.message_id}`.slice(0, 100) : fields.kofi_transaction_id;
const forwarded = testSample ? JSON.stringify({ ...fields, kofi_transaction_id: transactionId }) : raw;

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);
const present = (value) => typeof value === 'string' && value.trim() !== '';

return [
  {
    json: {
      malformed: false,
      formBody: `data=${encodeURIComponent(forwarded)}`,
      testSample,
      payloadBytes: raw.length,
      kofiTransactionId: text(transactionId, 100),
      messageId: text(fields.message_id, 100),
      email: text(fields.email, 320),
      fromName: text(fields.from_name, 100),
      amount: text(fields.amount, 40),
      type: text(fields.type, 40),
      currency: text(fields.currency, 10),
      isSubscriptionPayment: fields.is_subscription_payment === true,
      isFirstSubscriptionPayment: fields.is_first_subscription_payment === true,
      tierName: text(fields.tier_name, 100),
      shopItemCount: Array.isArray(fields.shop_items) ? fields.shop_items.length : 0,
      shippingPresent: fields.shipping !== null && typeof fields.shipping === 'object',
      emailPresent: present(fields.email),
      fromNamePresent: present(fields.from_name),
      messagePresent: present(fields.message),
      isPublic: fields.is_public === true,
      paymentTimestamp: text(fields.timestamp, 40),
    },
  },
];
