import test from 'node:test';
import assert from 'node:assert/strict';
import { bundleDiscount, commissionOf, inclusiveTax, priceLine } from '../src/modules/pricing/engine.js';

const base = { kind: 'room', baseRatePaise: 240_000, startDate: '2026-12-11', endDate: '2026-12-13', qty: 1, gstBps: 1200 };

test('two nights at the base rate', () => {
  const p = priceLine(base);
  assert.equal(p.days, 2);
  assert.equal(p.totalPaise, 480_000);
  assert.equal(p.perDay.length, 2);
});

test('quantity multiplies the total', () => {
  assert.equal(priceLine({ ...base, qty: 3 }).totalPaise, 1_440_000);
});

test('weekend uplift only touches Fri and Sat nights', () => {
  // 11 Dec 2026 is a Friday. Nights: Fri 11, Sat 12, Sun 13.
  const rules = [{ kind: 'weekday_uplift', weekdays: [5, 6], uplift_bps: 2500 }];
  const p = priceLine({ ...base, endDate: '2026-12-14', listingRules: rules });
  assert.deepEqual(p.perDay.map((d) => d.paise), [300_000, 300_000, 240_000]);
});

test('date uplift is inclusive of both ends', () => {
  const rules = [{ kind: 'date_uplift', starts_on: '2026-12-12', ends_on: '2026-12-12', uplift_bps: 1000 }];
  const p = priceLine({ ...base, listingRules: rules });
  assert.deepEqual(p.perDay.map((d) => d.paise), [240_000, 264_000]);
});

test('owner and platform uplifts compound in order', () => {
  const p = priceLine({
    ...base,
    endDate: '2026-12-12',
    listingRules: [{ kind: 'weekday_uplift', weekdays: [5], uplift_bps: 1000 }],
    platformRules: [{ kind: 'uplift', listing_kind: null, starts_on: '2026-12-01', ends_on: '2026-12-31', value_bps: 500 }],
  });
  assert.equal(p.totalPaise, Math.round(Math.round(240_000 * 1.1) * 1.05));
});

test('a platform uplift for another kind is ignored', () => {
  const p = priceLine({ ...base, platformRules: [{ kind: 'uplift', listing_kind: 'bike', starts_on: '2026-01-01', ends_on: null, value_bps: 5000 }] });
  assert.equal(p.totalPaise, 480_000);
});

test('minimum stay rule rejects a short booking with a stable code', () => {
  const rules = [{ kind: 'min_stay', starts_on: '2026-12-01', ends_on: '2026-12-31', min_days: 3 }];
  assert.throws(() => priceLine({ ...base, listingRules: rules }), (e) => e.code === 'MIN_STAY_NOT_MET' && e.status === 422);
  assert.doesNotThrow(() => priceLine({ ...base, endDate: '2026-12-14', listingRules: rules }));
});

test('GST is the inclusive part of the price', () => {
  assert.equal(inclusiveTax(112_00, 1200), 1200);
  assert.equal(priceLine(base).taxPaise, Math.round((480_000 * 1200) / 11_200));
});

test('commission rounds to whole paise', () => {
  assert.equal(commissionOf(100_000, 1500), 15_000);
  assert.equal(commissionOf(333, 1000), 33);
});

test('bundle saving needs three different services', () => {
  const rule = { value_paise: 20_000 };
  assert.equal(bundleDiscount(['room', 'bike', 'parking'], rule), 20_000);
  assert.equal(bundleDiscount(['room', 'bike'], rule), 0);
  assert.equal(bundleDiscount(['room', 'room', 'bike'], rule), 0);
  assert.equal(bundleDiscount(['room', 'bike', 'parking'], null), 0);
});
