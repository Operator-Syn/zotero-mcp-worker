const input = $input.first().json;
const rawError = input.error ?? input.message ?? null;
const message = String(
  typeof rawError === 'string'
    ? rawError
    : (rawError?.message ?? rawError?.description ?? input.description ?? 'prune failed'),
).slice(0, 500);
const prepared = $('Prepare Prune').first().json;
const retentionDays = typeof prepared.retentionDays === 'number' ? prepared.retentionDays : null;
return [
  {
    json: {
      workflow: 'kofi-100-workflow-log-prune',
      executionId: $execution?.id ?? null,
      stage: 'prune',
      level: 'error',
      kofiTransactionId: null,
      messageId: null,
      outcome: 'prune_failed',
      detail: { retentionDays },
      error: message,
    },
  },
];
