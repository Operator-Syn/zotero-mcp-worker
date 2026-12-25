// The route is the n8n-side choice of which child runs; it grants nothing. The Worker still
// verifies the token and classifies the payment, and a type this table does not know goes to
// kofi-070-other-type, which records it and runs the same email path.
const delivery = $('Parse Delivery').first().json;
const tier = typeof delivery.tierName === 'string' ? delivery.tierName.trim() : '';
const route =
  delivery.type === 'Donation'
    ? 'tip'
    : delivery.type === 'Subscription'
      ? tier !== ''
        ? 'membership'
        : 'monthly'
      : delivery.type === 'Shop Order'
        ? 'shop-order'
        : 'other';
const children = {
  tip: 'kofi-020-tip',
  monthly: 'kofi-030-monthly',
  membership: 'kofi-040-membership',
  'shop-order': 'kofi-050-shop-order',
  other: 'kofi-070-other-type',
};
return [{ json: { ...delivery, route, child: children[route] } }];
