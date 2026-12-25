const delivery = $('When Executed by Another Workflow').first().json;
return [{ json: { ...delivery, emailHint: { kind: 'monthly' } } }];
