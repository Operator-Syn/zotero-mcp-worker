const delivery = $('When Executed by Another Workflow').first().json;
return [
  {
    json: {
      workflow: 'kofi-070-other-type',
      executionId: $execution?.id ?? null,
      stage: 'route',
      level: 'info',
      kofiTransactionId: delivery?.kofiTransactionId ?? null,
      messageId: delivery?.messageId ?? null,
      outcome: 'routed',
      detail: { route: 'other', type: delivery.type ?? null },
      error: null,
    },
  },
];
