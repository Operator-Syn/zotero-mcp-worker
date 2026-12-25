const delivery = $('When Executed by Another Workflow').first().json;
return [
  {
    json: {
      workflow: 'kofi-020-tip',
      executionId: $execution?.id ?? null,
      stage: 'route',
      level: 'info',
      kofiTransactionId: delivery?.kofiTransactionId ?? null,
      messageId: delivery?.messageId ?? null,
      outcome: 'routed',
      detail: { route: 'tip', type: delivery.type ?? null },
      error: null,
    },
  },
];
