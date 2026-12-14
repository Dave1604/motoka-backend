import { describe, it, expect, jest, beforeEach } from '@jest/globals';

/**
 * Lagos renewals are priced from renewal_items.price_lagos. Two bugs used to
 * break this: the guest checkout priced without the state (so Lagos customers
 * paid the default price), and the 60s items cache ignored the state (so a
 * Lagos request could be served another state's prices, or the reverse).
 */

const ITEMS = [
  { item_key: 'roadworthiness', name: 'Roadworthiness', price: 2000000, price_lagos: 1500000, required: true, active: true },
  { item_key: 'insurance', name: 'Insurance', price: 500000, price_lagos: null, required: false, active: true },
];

let queryCount = 0;
jest.unstable_mockModule('../config/supabase.js', () => ({
  getSupabaseAdmin: () => ({
    from: () => {
      const builder = {
        select: () => builder,
        order: () => builder,
        eq: () => builder,
        then: (resolve) => {
          queryCount += 1;
          return Promise.resolve({ data: ITEMS, error: null }).then(resolve);
        },
      };
      return builder;
    },
  }),
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logError: jest.fn(), logInfo: jest.fn(), logWarn: jest.fn(), logDebug: jest.fn(),
}));

const { getRenewalItems, validateRenewalItemsSelection } = await import('../services/payment/renewalItems.service.js');

describe('renewal item pricing by state', () => {
  beforeEach(() => {
    queryCount = 0;
  });

  it('prices Lagos renewals at price_lagos', async () => {
    const result = await validateRenewalItemsSelection(['roadworthiness', 'insurance'], 'Lagos');
    expect(result).toEqual({ valid: true, total: 2000000 });
  });

  it('prices other states at the default price', async () => {
    const result = await validateRenewalItemsSelection(['roadworthiness', 'insurance'], 'Abuja');
    expect(result).toEqual({ valid: true, total: 2500000 });
  });

  it('falls back to the default price when price_lagos is null', async () => {
    const items = await getRenewalItems({ state: 'Lagos' });
    expect(items.find((i) => i.id === 'insurance').price).toBe(500000);
  });

  it('does not serve a cached non-Lagos price to a Lagos request', async () => {
    await getRenewalItems({ state: 'Abuja' });
    const lagos = await getRenewalItems({ state: 'Lagos' });
    expect(lagos.find((i) => i.id === 'roadworthiness').price).toBe(1500000);
  });

  it('does not serve a cached Lagos price to a non-Lagos request', async () => {
    await getRenewalItems({ state: 'Lagos' });
    const abuja = await getRenewalItems({ state: 'Abuja' });
    expect(abuja.find((i) => i.id === 'roadworthiness').price).toBe(2000000);
  });

  it('reuses the cache for the same state', async () => {
    await getRenewalItems({ state: 'Kano' });
    await getRenewalItems({ state: 'Kano' });
    expect(queryCount).toBe(1);
  });
});
