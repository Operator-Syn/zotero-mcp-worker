const delivery = $('When Executed by Another Workflow').first().json;
return [
  {
    json: {
      workflow: 'kofi-050-shop-order',
      executionId: $execution?.id ?? null,
      stage: 'route',
      level: 'info',
      kofiTransactionId: delivery?.kofiTransactionId ?? null,
      messageId: delivery?.messageId ?? null,
      outcome: 'routed',
      detail: { route: 'shop-order', type: delivery.type ?? null },
      error: null,
    },
  },
];
