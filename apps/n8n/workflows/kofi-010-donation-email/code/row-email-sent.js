const input = $input.first().json;
const fetched = $('Fetch Donation Code').first().json;
return [
  {
    json: {
      workflow: 'kofi-010-donation-email',
      executionId: $execution?.id ?? null,
      stage: 'email',
      level: (fetched.codeStatus === 'ok' && input.marked === true) ? 'info' : 'warn',
      kofiTransactionId: fetched.delivery?.kofiTransactionId ?? null,
      messageId: fetched.delivery?.messageId ?? null,
      outcome: input.marked !== true ? 'email_sent_state_unmarked' : (fetched.codeStatus === 'ok' ? 'email_sent' : 'email_sent_without_code'),
      detail: { gmailId: $('Send Claim Email').first().json.id ?? null, gmailThreadId: $('Send Claim Email').first().json.threadId ?? null, codeStatus: fetched.codeStatus ?? null, codeError: fetched.codeError ?? null, codeAttempts: fetched.attempts ?? null, amount: fetched.delivery?.amount ?? null, emailAttempt: input.attempt ?? null, stateMarked: input.marked ?? null, markStatus: input.markStatus ?? null, markError: input.markError ?? null },
      error: input.markError ?? fetched.codeError ?? null,
    },
  },
];
