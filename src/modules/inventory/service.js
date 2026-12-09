import { env } from '../../config/env.js';
import { q, q1 } from '../../core/db.js';
import { conflict, notFound } from '../../core/errors.js';

/**
 * Inventory is claims against a listing. Rooms and bikes have a capacity equal to
 * their active units, parking has a fixed pool. Holds, confirmed bookings and owner
 * blocks are all rows in inventory_claims, so availability is one subtraction.
 *
 * Callers must run inside a transaction when they create or change a claim, because
 * the listing row is locked to serialise competing buyers.
 */
const LIVE = `(c.status = 'confirmed' or (c.status = 'held' and c.hold_expires_at > now()))`;

export async function capacityOf(db, listing) {
  if (listing.kind === 'parking') return listing.capacity;
  const row = await q1(db, `select count(*)::int as n from units where listing_id=$1 and status='active'`, [listing.id]);
  return row.n;
}

export async function usedCapacity(db, listingId, startDate, endDate, excludeClaimIds = []) {
  const row = await q1(
    db,
    `select coalesce(sum(c.qty), 0)::int as used
       from inventory_claims c
      where c.listing_id = $1 and ${LIVE}
        and c.during && daterange($2::date, $3::date, '[)')
        and c.id <> all($4::uuid[])`,
    [listingId, startDate, endDate, excludeClaimIds],
  );
  return row.used;
}

export async function remaining(db, listing, startDate, endDate, excludeClaimIds = []) {
  const [cap, used] = await Promise.all([capacityOf(db, listing), usedCapacity(db, listing.id, startDate, endDate, excludeClaimIds)]);
  return Math.max(0, cap - used);
}

/** Locks the listing row so two buyers cannot both take the last unit. */
export async function lockListing(client, listingId) {
  const listing = await q1(client, 'select * from listings where id=$1 and active for update', [listingId]);
  if (!listing) throw notFound('Listing');
  return listing;
}

export async function createHold(client, { listing, userId, startDate, endDate, qty = 1 }) {
  const free = await remaining(client, listing, startDate, endDate);
  if (free < qty) throw conflict('UNIT_UNAVAILABLE', 'Not enough availability for these dates', { details: { remaining: free } });
  return q1(
    client,
    `insert into inventory_claims (listing_id, user_id, source, status, qty, during, hold_expires_at)
     values ($1, $2, 'hold', 'held', $3, daterange($4::date, $5::date, '[)'), now() + make_interval(mins => $6))
     returning *`,
    [listing.id, userId, qty, startDate, endDate, env.HOLD_TTL_MINUTES],
  );
}

/** Pushes a hold's expiry out, for example while the guest is on the payment page. */
export const extendHold = (db, claimId, minutes) =>
  db.query(`update inventory_claims set hold_expires_at = now() + make_interval(mins => $2) where id=$1 and status='held'`, [claimId, minutes]);

export const releaseClaim = (db, claimId, status = 'released') =>
  db.query(`update inventory_claims set status=$2, hold_expires_at=null where id=$1 and status in ('held','confirmed')`, [claimId, status]);

export const confirmClaim = (db, claimId, lineId) =>
  db.query(`update inventory_claims set status='confirmed', source='booking', booking_line_id=$2, hold_expires_at=null where id=$1 and status='held'`, [claimId, lineId]);

/** True while the hold is still reserving the stock. */
export async function holdIsLive(db, claimId) {
  const row = await q1(db, `select 1 as ok from inventory_claims c where c.id=$1 and c.status='held' and c.hold_expires_at > now()`, [claimId]);
  return Boolean(row);
}

/** Frees holds that ran out. Called by the worker; safe to run often. */
export async function expireHolds(db) {
  const rows = await q(db, `update inventory_claims set status='expired' where status='held' and hold_expires_at <= now() returning id`);
  return rows.length;
}
