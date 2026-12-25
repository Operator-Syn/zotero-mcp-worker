const input = $input.first().json;
const fetched = $('Fetch Donation Code').first().json;
return [
  {
    json: {
      workflow: 'kofi-010-donation-email',
      executionId: $execution?.id ?? null,
      stage: 'email',
      level: 'error',
      kofiTransactionId: fetched.delivery?.kofiTransactionId ?? null,
      messageId: fetched.delivery?.messageId ?? null,
      outcome: 'email_failed',
      detail: { codeStatus: fetched.codeStatus ?? null, codeError: fetched.codeError ?? null, amount: fetched.delivery?.amount ?? null, emailAttempt: input.attempt ?? null, stateMarked: input.marked ?? null, markStatus: input.markStatus ?? null, markError: input.markError ?? null, gmailError: input.gmailError ?? null },
      error: input.gmailError ?? 'gmail send failed',
    },
  },
];
