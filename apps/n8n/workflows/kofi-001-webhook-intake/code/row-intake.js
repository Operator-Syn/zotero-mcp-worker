const parsed = $('Parse Delivery').first().json;
return [
  {
    json: {
      workflow: 'kofi-001-webhook-intake',
      executionId: $execution?.id ?? null,
      stage: 'intake',
      level: 'info',
      kofiTransactionId: parsed?.kofiTransactionId ?? null,
      messageId: parsed?.messageId ?? null,
      outcome: 'webhook_received',
      detail: { type: parsed.type ?? null, amount: parsed.amount ?? null, currency: parsed.currency ?? null, isPublic: parsed.isPublic ?? null, isSubscriptionPayment: parsed.isSubscriptionPayment ?? null, isFirstSubscriptionPayment: parsed.isFirstSubscriptionPayment ?? null, tierName: parsed.tierName ?? null, shopItemCount: parsed.shopItemCount ?? 0, shippingPresent: parsed.shippingPresent ?? null, messagePresent: parsed.messagePresent ?? null, emailPresent: parsed.emailPresent ?? null, fromNamePresent: parsed.fromNamePresent ?? null, paymentTimestamp: parsed.paymentTimestamp ?? null, payloadBytes: parsed.payloadBytes ?? null, testSample: parsed.testSample === true },
      error: null,
    },
  },
];
