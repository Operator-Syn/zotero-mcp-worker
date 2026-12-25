const input = $input.first().json;
return [
  {
    json: {
      workflow: 'kofi-010-donation-email',
      executionId: $execution?.id ?? null,
      stage: 'email',
      level: 'error',
      kofiTransactionId: input.delivery?.kofiTransactionId ?? null,
      messageId: input.delivery?.messageId ?? null,
      outcome: input.claim === 'in_progress' ? 'email_in_progress' : 'email_claim_failed',
      detail: { claim: input.claim ?? null, claimStatus: input.claimStatus ?? null, claimError: input.claimError ?? null, amount: input.delivery?.amount ?? null, emailPresent: Boolean(input.delivery?.email) },
      error: input.claimError ?? (input.claim === 'in_progress' ? 'email claim in progress' : 'email claim failed'),
    },
  },
];
