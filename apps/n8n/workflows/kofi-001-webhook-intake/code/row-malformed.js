const parsed = $('Parse Delivery').first().json;
return [
  {
    json: {
      workflow: 'kofi-001-webhook-intake',
      executionId: $execution?.id ?? null,
      stage: 'parse',
      level: 'warn',
      kofiTransactionId: parsed?.kofiTransactionId ?? null,
      messageId: parsed?.messageId ?? null,
      outcome: 'malformed_body',
      detail: { reason: parsed.malformedReason ?? 'unknown' },
      error: parsed.malformedReason ?? 'malformed_body',
    },
  },
];
