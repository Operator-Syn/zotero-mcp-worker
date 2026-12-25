const input = $input.first().json;
return [
  {
    json: {
      workflow: 'kofi-060-worker-record',
      executionId: $execution?.id ?? null,
      stage: 'forward',
      level: 'error',
      kofiTransactionId: input.delivery?.kofiTransactionId ?? null,
      messageId: input.delivery?.messageId ?? null,
      outcome: input.status === 0 ? 'worker_unreachable' : 'worker_http_' + input.status,
      detail: { status: input.status ?? null, workerBody: input.body ?? null, forwardError: input.forwardError ?? null, amount: input.delivery?.amount ?? null },
      error: input.status === 0 ? (input.forwardError ?? 'worker unreachable') : ('HTTP ' + input.status + (typeof input.body === 'object' && input.body !== null && input.body.error ? ' ' + input.body.error : (typeof input.body === 'string' ? ' ' + input.body.slice(0, 200) : ''))),
    },
  },
];
