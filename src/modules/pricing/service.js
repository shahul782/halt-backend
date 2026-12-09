import { env } from '../../config/env.js';
import { q, q1 } from '../../core/db.js';
import { bundleDiscount, commissionOf, priceLine } from './engine.js';

/** Prices one listing for a date range using the owner's rules and ops rules in force. */
export async function priceListing(db, listing, { startDate, endDate, qty = 1 }) {
  const [listingRules, platformRules] = await Promise.all([
    q(db, 'select * from rate_rules where listing_id=$1', [listing.id]),
    q(
      db,
      `select * from pricing_rules
        where kind='uplift' and active and starts_on <= $2::date and (ends_on is null or ends_on >= $1::date)
          and (listing_kind is null or listing_kind = $3)`,
      [startDate, endDate, listing.kind],
    ),
  ]);
  return priceLine({
    kind: listing.kind,
    baseRatePaise: listing.base_rate_paise,
    startDate,
    endDate,
    qty,
    listingRules,
    platformRules,
    gstBps: env.gstBps[listing.kind],
  });
}

export const activeBundleRule = (db) =>
  q1(db, `select * from pricing_rules where kind='bundle' and active and starts_on <= current_date and (ends_on is null or ends_on >= current_date) order by created_at desc limit 1`);

/** Commission in basis points for a listing kind, falling back to the platform default. */
export async function commissionBps(db, kind) {
  const rule = await q1(
    db,
    `select value_bps from pricing_rules where kind='commission' and active and listing_kind=$1 and starts_on <= current_date and (ends_on is null or ends_on >= current_date) order by created_at desc limit 1`,
    [kind],
  );
  return rule?.value_bps ?? env.DEFAULT_COMMISSION_BPS;
}

export const commission = (paise, bps) => commissionOf(paise, bps);

/**
 * Prices a set of lines and applies the bundle saving.
 * @param lines [{ listing, startDate, endDate, qty }]
 */
export async function quote(db, lines) {
  const priced = [];
  for (const l of lines) {
    const p = await priceListing(db, l.listing, l);
    priced.push({ listingId: l.listing.id, kind: l.listing.kind, startDate: l.startDate, endDate: l.endDate, ...p });
  }
  const subtotal = priced.reduce((s, l) => s + l.totalPaise, 0);
  const discount = bundleDiscount(priced.map((l) => l.kind), await activeBundleRule(db));
  return { lines: priced, subtotalPaise: subtotal, discountPaise: Math.min(discount, subtotal), totalPaise: subtotal - Math.min(discount, subtotal), currency: 'INR', taxesIncluded: true };
}
