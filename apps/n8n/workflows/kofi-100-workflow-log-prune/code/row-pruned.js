const result = $input.first().json;
const retentionDays = Number($('Prepare Prune').first().json.retentionDays ?? 90);
return [
  {
    json: {
      workflow: 'kofi-100-workflow-log-prune',
      executionId: $execution?.id ?? null,
      stage: 'prune',
      level: 'info',
      kofiTransactionId: null,
      messageId: null,
      outcome: 'rows_pruned',
      detail: { deleted: Number(result.deleted ?? 0), retentionDays },
      error: null,
    },
  },
];
