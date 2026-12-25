const input = $input.first().json;
const claim = input.claim ?? null;
return [
  {
    json: {
      workflow: 'kofi-010-donation-email',
      executionId: $execution?.id ?? null,
      stage: 'decision',
      level: 'info',
      kofiTransactionId: input.delivery?.kofiTransactionId ?? null,
      messageId: input.delivery?.messageId ?? null,
      outcome: claim === 'sent' ? 'email_already_sent' : (claim === 'not_claimable' ? 'email_not_claimable' : ((input.body?.outcome === 'pending' && input.body?.created !== true) ? 'pending_replay' : (input.body?.outcome ?? 'unknown'))),
      detail: { workerStatus: input.status ?? null, created: input.body?.created ?? null, received: input.body?.received ?? null, amount: input.delivery?.amount ?? null, emailPresent: Boolean(input.delivery?.email), claim, emailAttempt: input.attempt ?? null, claimStatus: input.claimStatus ?? null, claimError: input.claimError ?? null },
      error: null,
    },
  },
];
