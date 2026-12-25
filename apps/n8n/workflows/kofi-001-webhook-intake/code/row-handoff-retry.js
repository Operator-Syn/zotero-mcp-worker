const handed = $('Prepare Handoff').first().json;
const result = $input.first().json;
return [
  {
    json: {
      workflow: 'kofi-001-webhook-intake',
      executionId: $execution?.id ?? null,
      stage: 'handoff',
      level: 'error',
      kofiTransactionId: handed?.kofiTransactionId ?? null,
      messageId: handed?.messageId ?? null,
      outcome: 'handoff_retry',
      detail: { child: handed.child ?? null, route: handed.route ?? null, respond: result.respond ?? null },
      error: result.respond ?? 'child_returned_no_respond',
    },
  },
];
