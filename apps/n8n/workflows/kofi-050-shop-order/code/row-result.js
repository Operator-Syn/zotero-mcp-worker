const input = $input.first().json;
const respond = typeof input.respond === 'string' && input.respond !== '' ? input.respond : 'workflow_retry';
const delivery = $('When Executed by Another Workflow').first().json;
return [
  {
    json: {
      workflow: 'kofi-050-shop-order',
      executionId: $execution?.id ?? null,
      stage: 'result',
      level: respond === 'ok' ? 'info' : 'error',
      kofiTransactionId: delivery?.kofiTransactionId ?? null,
      messageId: delivery?.messageId ?? null,
      outcome: respond === 'ok' ? 'completed' : 'failed',
      detail: { route: 'shop-order', respond },
      respond,
      error: respond === 'ok' ? null : respond,
    },
  },
];
