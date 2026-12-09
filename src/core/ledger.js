import crypto from 'node:crypto';

/**
 * Append-only double-entry ledger. Every posting is a set of entries that sums to
 * zero: total debits equal total credits. The database also blocks UPDATE and DELETE.
 *
 * Accounts used:
 *   gateway_clearing          money held by the payment gateway for us
 *   partner_payable:<id>      what we owe a partner
 *   platform_revenue          our commission
 *   platform_promo            discounts we fund (bundle saving)
 *   refund_clearing           money going back to guests
 */
export const account = {
  gateway: 'gateway_clearing',
  partner: (id) => `partner_payable:${id}`,
  revenue: 'platform_revenue',
  promo: 'platform_promo',
  refunds: 'refund_clearing',
};

export function assertBalanced(entries) {
  let debit = 0;
  let credit = 0;
  for (const e of entries) {
    if (!Number.isInteger(e.amount) || e.amount <= 0) throw new Error(`Ledger amount must be a positive integer, got ${e.amount}`);
    if (e.direction === 'debit') debit += e.amount;
    else if (e.direction === 'credit') credit += e.amount;
    else throw new Error(`Bad ledger direction ${e.direction}`);
  }
  if (debit !== credit) throw new Error(`Ledger posting out of balance: debit ${debit}, credit ${credit}`);
  return debit;
}

/** Writes one balanced posting using the caller's transaction. Zero-amount entries are dropped. */
export async function post(db, { bookingId = null, lineId = null, memo, entries }) {
  const live = entries.filter((e) => e.amount !== 0);
  if (live.length === 0) return null;
  assertBalanced(live);
  const txnId = crypto.randomUUID();
  const values = [];
  const params = [txnId, bookingId, lineId, memo];
  live.forEach((e, n) => {
    params.push(e.account, e.direction, e.amount);
    const b = 5 + n * 3;
    values.push(`($1, $2, $3, $4, $${b}, $${b + 1}, $${b + 2})`);
  });
  await db.query(
    `insert into ledger_entries (txn_id, booking_id, booking_line_id, memo, account, direction, amount_paise) values ${values.join(', ')}`,
    params,
  );
  return txnId;
}
