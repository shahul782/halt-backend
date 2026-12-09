import { env } from '../../config/env.js';
import { pool, q, q1, tx } from '../../core/db.js';
import { conflict, notFound } from '../../core/errors.js';
import { createHold, extendHold, lockListing, releaseClaim } from '../inventory/service.js';
import { priceListing, quote } from '../pricing/service.js';

/** Cart with live holds and a single price that includes the bundle saving. */
export async function getCart(userId, db = pool) {
  const rows = await q(
    db,
    `select cl.id, cl.start_date, cl.end_date, cl.qty, cl.claim_id,
            l.id as listing_id, l.kind, l.name, l.base_rate_paise, l.deposit_paise, l.attrs,
            o.id as outlet_id, o.name as outlet_name, o.area,
            c.hold_expires_at, (c.status = 'held' and c.hold_expires_at > now()) as hold_live
       from carts ct
       join cart_lines cl on cl.cart_id = ct.id
       join listings l on l.id = cl.listing_id
       join outlets o on o.id = l.outlet_id
       join inventory_claims c on c.id = cl.claim_id
      where ct.user_id = $1
      order by cl.created_at`,
    [userId],
  );
  if (rows.length === 0) return { lines: [], expiresAt: null, pricing: null };

  const pricing = await quote(
    db,
    rows.map((r) => ({ listing: { id: r.listing_id, kind: r.kind, base_rate_paise: r.base_rate_paise }, startDate: r.start_date, endDate: r.end_date, qty: r.qty })),
  );
  const live = rows.filter((r) => r.hold_live);
  return {
    lines: rows.map((r, i) => ({
      id: r.id,
      listing: { id: r.listing_id, kind: r.kind, name: r.name, attrs: r.attrs },
      outlet: { id: r.outlet_id, name: r.outlet_name, area: r.area },
      startDate: r.start_date,
      endDate: r.end_date,
      qty: r.qty,
      totalPaise: pricing.lines[i].totalPaise,
      depositPaise: r.deposit_paise * r.qty,
      holdLive: r.hold_live,
    })),
    expiresAt: live.length ? new Date(Math.min(...live.map((r) => new Date(r.hold_expires_at)))).toISOString() : null,
    pricing: { subtotalPaise: pricing.subtotalPaise, discountPaise: pricing.discountPaise, totalPaise: pricing.totalPaise, taxesIncluded: true },
    depositPaise: rows.reduce((s, r) => s + r.deposit_paise * r.qty, 0),
  };
}

/**
 * Puts a service in the cart and holds the stock for HOLD_TTL_MINUTES.
 * Adding the same listing again replaces the earlier line, so dates can be changed.
 * Every hold in the cart gets the same fresh timer, so the guest sees one countdown.
 */
export async function addLine(userId, { listingId, startDate, endDate, qty }) {
  await tx(async (c) => {
    const cart = (await q1(c, 'select id from carts where user_id=$1', [userId])) ?? (await q1(c, 'insert into carts (user_id) values ($1) returning id', [userId]));
    const listing = await lockListing(c, listingId);
    await priceListing(c, listing, { startDate, endDate, qty }); // fails early on a minimum-stay rule

    const old = await q1(c, 'select id, claim_id from cart_lines where cart_id=$1 and listing_id=$2', [cart.id, listingId]);
    if (old) {
      await releaseClaim(c, old.claim_id);
      await c.query('delete from cart_lines where id=$1', [old.id]);
    }
    const claim = await createHold(c, { listing, userId, startDate, endDate, qty });
    await c.query('insert into cart_lines (cart_id, listing_id, start_date, end_date, qty, claim_id) values ($1,$2,$3,$4,$5,$6)', [cart.id, listingId, startDate, endDate, qty, claim.id]);

    const all = await q(c, 'select claim_id from cart_lines where cart_id=$1', [cart.id]);
    for (const l of all) await extendHold(c, l.claim_id, env.HOLD_TTL_MINUTES);
  });
  return getCart(userId);
}

export async function removeLine(userId, lineId) {
  await tx(async (c) => {
    const line = await q1(c, `select cl.id, cl.claim_id from cart_lines cl join carts ct on ct.id = cl.cart_id where cl.id=$1 and ct.user_id=$2 for update of cl`, [lineId, userId]);
    if (!line) throw notFound('Cart line');
    await releaseClaim(c, line.claim_id);
    await c.query('delete from cart_lines where id=$1', [lineId]);
  });
  return getCart(userId);
}

export async function clearCart(userId) {
  await tx(async (c) => {
    const lines = await q(c, `select cl.id, cl.claim_id from cart_lines cl join carts ct on ct.id = cl.cart_id where ct.user_id=$1`, [userId]);
    for (const l of lines) await releaseClaim(c, l.claim_id);
    await c.query('delete from cart_lines where cart_id in (select id from carts where user_id=$1)', [userId]);
  });
  return getCart(userId);
}

/** Price only, nothing is held. */
export async function quoteOnly(lines) {
  const listings = [];
  for (const l of lines) {
    const listing = await q1(pool, 'select * from listings where id=$1 and active', [l.listingId]);
    if (!listing) throw notFound('Listing');
    listings.push({ listing, ...l });
  }
  return quote(pool, listings);
}

export { conflict };
