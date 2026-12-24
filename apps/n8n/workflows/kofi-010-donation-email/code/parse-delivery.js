// Ko-fi posts application/x-www-form-urlencoded with one `data` field holding JSON. n8n parses
// that into $json.body.data (a string). The raw payload is re-encoded exactly as Ko-fi sent it so
// the Worker receives the same fields, and the email's recipient and amount are read here.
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

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);

return [
  {
    json: {
      malformed: false,
      formBody: `data=${encodeURIComponent(raw)}`,
      kofiTransactionId: text(fields.kofi_transaction_id, 100),
      messageId: text(fields.message_id, 100),
      email: text(fields.email, 320),
      fromName: text(fields.from_name, 100),
      amount: text(fields.amount, 40),
    },
  },
];
