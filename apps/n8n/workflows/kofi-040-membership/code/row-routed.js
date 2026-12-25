const delivery = $('When Executed by Another Workflow').first().json;
return [
  {
    json: {
      workflow: 'kofi-040-membership',
      executionId: $execution?.id ?? null,
      stage: 'route',
      level: 'info',
      kofiTransactionId: delivery?.kofiTransactionId ?? null,
      messageId: delivery?.messageId ?? null,
      outcome: 'routed',
      detail: { route: 'membership', type: delivery.type ?? null },
      error: null,
    },
  },
];
