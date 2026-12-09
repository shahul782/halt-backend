import { logger } from '../../core/logger.js';
import { env } from '../../config/env.js';
import { pool, q, q1, tx } from '../../core/db.js';
import { badRequest, conflict, notFound, unprocessable } from '../../core/errors.js';
import { account, post } from '../../core/ledger.js';
import { emit } from '../../core/outbox.js';
import { decodeKeyset, keysetPage, keysetWhere } from '../../core/pagination.js';
import { makePassToken } from '../../core/tokens.js';
import { todayIST } from '../../core/dates.js';
import { gateway } from '../../adapters/payments.js';
import { commission, commissionBps, priceListing, quote } from '../pricing/service.js';
import { confirmClaim, createHold, holdIsLive, lockListing, releaseClaim, remaining } from '../inventory/service.js';

// ───────────────────────── checkout ─────────────────────────

/**
 * Turns the cart into a booking that waits for payment. Holds are re-checked and
 * prices are recomputed here, so a stale cart can never be charged at an old price.
 */
export async function createBooking(userId, { adults, leadTraveller, vehicleNumber }) {
  const bookingId = await tx(async (c) => {
    const cart = await q1(c, 'select id from carts where user_id=$1 for update', [userId]);
    const rows = cart
      ? await q(
          c,
          `select cl.*, l.kind, l.base_rate_paise, l.deposit_paise, l.max_adults, l.outlet_id, l.id as lid
             from cart_lines cl join listings l on l.id = cl.listing_id
            where cl.cart_id = $1 order by cl.created_at for update of cl`,
          [cart.id],
        )
      : [];
    if (rows.length === 0) throw unprocessable('CART_EMPTY', 'Your cart is empty');

    for (const r of rows) {
      if (!(await holdIsLive(c, r.claim_id))) throw conflict('HOLD_EXPIRED', 'Your hold ran out. Review the cart and try again', { details: { lineId: r.id } });
      if (r.kind === 'room' && r.max_adults && adults > r.max_adults * r.qty) throw unprocessable('TOO_MANY_ADULTS', `This room takes at most ${r.max_adults} adults`, { details: { lineId: r.id } });
    }

    const kinds = new Set(rows.map((r) => r.kind));
    await assertDocuments(c, userId, rows);
    if (kinds.has('parking') && !vehicleNumber) throw unprocessable('VEHICLE_NUMBER_REQUIRED', 'Add the vehicle number for parking');

    const pricing = await quote(c, rows.map((r) => ({ listing: { id: r.lid, kind: r.kind, base_rate_paise: r.base_rate_paise }, startDate: r.start_date, endDate: r.end_date, qty: r.qty })));
    const startDate = rows.map((r) => r.start_date).sort()[0];
    const endDate = rows.map((r) => r.end_date).sort().at(-1);

    const booking = await q1(
      c,
      `insert into bookings (user_id, status, adults, start_date, end_date, subtotal_paise, discount_paise, total_paise, lead_traveller, vehicle_number, payment_due_at)
       values ($1,'pending_payment',$2,$3,$4,$5,$6,$7,$8,$9, now() + make_interval(mins => $10)) returning id`,
      [userId, adults, startDate, endDate, pricing.subtotalPaise, pricing.discountPaise, pricing.totalPaise, JSON.stringify(leadTraveller), vehicleNumber ?? null, env.PAYMENT_WINDOW_MINUTES],
    );

    for (const [i, r] of rows.entries()) {
      const p = pricing.lines[i];
      const bps = await commissionBps(c, r.kind);
      const line = await q1(
        c,
        `insert into booking_lines (booking_id, listing_id, outlet_id, kind, status, start_date, end_date, qty, price_paise, tax_paise, commission_paise)
         values ($1,$2,$3,$4,'held',$5,$6,$7,$8,$9,$10) returning id`,
        [booking.id, r.lid, r.outlet_id, r.kind, r.start_date, r.end_date, r.qty, p.totalPaise, p.taxPaise, commission(p.totalPaise, bps)],
      );
      // Keep the stock reserved for the payment window and tie it to this line.
      await c.query(`update inventory_claims set booking_line_id=$2, hold_expires_at = now() + make_interval(mins => $3) where id=$1`, [r.claim_id, line.id, env.PAYMENT_WINDOW_MINUTES]);
      if (r.kind === 'bike' && r.deposit_paise > 0) {
        await c.query('insert into deposits (booking_line_id, amount_paise) values ($1,$2)', [line.id, r.deposit_paise * r.qty]);
      }
    }
    await c.query('delete from cart_lines where cart_id=$1', [cart.id]);
    return booking.id;
  });
  return getTrip(userId, bookingId);
}

async function assertDocuments(db, userId, rows) {
  const id = await q1(db, `select 1 as ok from documents where owner_user_id=$1 and kind='id_proof' and status <> 'rejected' limit 1`, [userId]);
  if (!id) throw unprocessable('ID_PROOF_REQUIRED', 'Upload an ID proof before paying');

  for (const r of rows.filter((x) => x.kind === 'bike')) {
    const lic = await q1(db, `select expires_on from documents where owner_user_id=$1 and kind='licence' and status <> 'rejected' order by created_at desc limit 1`, [userId]);
    if (!lic) throw unprocessable('LICENCE_REQUIRED', 'Upload your driving licence to rent a bike');
    if (lic.expires_on && lic.expires_on < r.end_date) throw unprocessable('LICENCE_EXPIRES_BEFORE_RETURN', 'Your driving licence expires before the bike is due back');
  }
}

/** Creates the gateway order. The UPI deposit hold is separate from the payment. */
export async function startPayment(userId, bookingId, { method, upiId }) {
  return tx(async (c) => {
    const b = await q1(c, `select * from bookings where id=$1 and user_id=$2 for update`, [bookingId, userId]);
    if (!b) throw notFound('Booking');
    if (b.status !== 'pending_payment') throw conflict('BOOKING_NOT_PAYABLE', 'This booking is not waiting for payment');
    if (new Date(b.payment_due_at) < new Date()) throw conflict('PAYMENT_WINDOW_EXPIRED', 'The payment window closed. Start again from the cart');

    const dep = await q1(c, `select coalesce(sum(d.amount_paise),0)::int as total from deposits d join booking_lines bl on bl.id = d.booking_line_id where bl.booking_id=$1`, [bookingId]);
    if (dep.total > 0) {
      // A card cannot carry a deposit hold, so a UPI ID is always needed when a bike is booked.
      if (!upiId) throw unprocessable('DEPOSIT_UPI_REQUIRED', 'A UPI ID is needed for the bike deposit hold');
      await c.query(`update deposits set upi_id=$2 where booking_line_id in (select id from booking_lines where booking_id=$1)`, [bookingId, upiId]);
    }

    const existing = await q1(c, `select * from payments where booking_id=$1 and purpose='booking' and status='created' and amount_paise=$2 order by created_at desc limit 1`, [bookingId, b.total_paise]);
    if (existing) return paymentView(existing, dep.total);

    const order = await gateway.createOrder({ amountPaise: b.total_paise, receipt: b.ref, notes: { bookingId, method } });
    const pay = await q1(
      c,
      `insert into payments (booking_id, purpose, provider, provider_order_id, amount_paise, method) values ($1,'booking',$2,$3,$4,$5) returning *`,
      [bookingId, gateway.name, order.orderId, b.total_paise, method],
    );
    return { ...paymentView(pay, dep.total), keyId: order.keyId };
  });
}

const paymentView = (p, depositPaise) => ({
  paymentId: p.id,
  provider: p.provider,
  orderId: p.provider_order_id,
  amountPaise: p.amount_paise,
  currency: 'INR',
  deposit: { requiredPaise: depositPaise, via: 'upi', charged: false },
});

// ───────────────────────── payment confirmed ─────────────────────────

/** Called once per captured payment, inside the webhook transaction. */
export async function onPaymentCaptured(c, payment) {
  return payment.purpose === 'extend' ? applyExtension(c, payment) : confirmBooking(c, payment);
}

async function confirmBooking(c, payment) {
  const b = await q1(c, 'select * from bookings where id=$1 for update', [payment.booking_id]);
  if (b.status === 'confirmed') return;

  if (b.status !== 'pending_payment') {
    // Money arrived for a booking that already lapsed. Return it and tell ops.
    await c.query(`insert into refunds (booking_id, amount_paise, reason) values ($1,$2,'payment_after_expiry')`, [b.id, payment.amount_paise]);
    await emit(c, 'payment.orphaned', b.id, { bookingId: b.id, amountPaise: payment.amount_paise });
    return;
  }

  const lines = await q(c, `select bl.*, o.partner_id from booking_lines bl join outlets o on o.id = bl.outlet_id where bl.booking_id=$1 order by bl.created_at`, [b.id]);
  for (const line of lines) {
    let claim = await q1(c, `select id from inventory_claims where booking_line_id=$1 and status='held'`, [line.id]);
    if (!claim) {
      // The hold lapsed while the guest paid. Try to take the stock again before giving up.
      try {
        const listing = await lockListing(c, line.listing_id);
        claim = await createHold(c, { listing, userId: b.user_id, startDate: line.start_date, endDate: line.end_date, qty: line.qty });
        await c.query('update inventory_claims set booking_line_id=$2 where id=$1', [claim.id, line.id]);
      } catch (err) {
        logger.warn({ err, bookingId: b.id, lineId: line.id }, 'booking: could not re-take lapsed hold, failing booking');
        return failForInventory(c, b, payment);
      }
    }
    await confirmClaim(c, claim.id, line.id);
  }

  await c.query(`update booking_lines set status='confirmed' where booking_id=$1`, [b.id]);
  await c.query(`update bookings set status='confirmed', updated_at=now() where id=$1`, [b.id]);

  // Ledger: the guest paid `total`; we funded `discount`; partners are owed price minus commission.
  const payable = new Map();
  let commissionTotal = 0;
  for (const l of lines) {
    payable.set(l.partner_id, (payable.get(l.partner_id) ?? 0) + (l.price_paise - l.commission_paise));
    commissionTotal += l.commission_paise;
  }
  await post(c, {
    bookingId: b.id,
    memo: `Booking ${b.ref} paid`,
    entries: [
      { account: account.gateway, direction: 'debit', amount: b.total_paise },
      { account: account.promo, direction: 'debit', amount: b.discount_paise },
      ...[...payable].map(([pid, amount]) => ({ account: account.partner(pid), direction: 'credit', amount })),
      { account: account.revenue, direction: 'credit', amount: commissionTotal },
    ],
  });

  const deposits = await q(c, `select d.* from deposits d join booking_lines bl on bl.id = d.booking_line_id where bl.booking_id=$1`, [b.id]);
  for (const d of deposits) {
    const hold = await gateway.authoriseDeposit({ amountPaise: d.amount_paise, upiId: d.upi_id, reference: `${b.ref}-${d.id}` });
    await c.query('update deposits set status=$2, provider_ref=$3 where id=$1', [d.id, hold.status, hold.ref]);
  }

  await emit(c, 'booking.confirmed', b.id, { bookingId: b.id, ref: b.ref, userId: b.user_id });
  for (const l of lines) await emit(c, 'partner.booking.created', l.id, { partnerId: l.partner_id, outletId: l.outlet_id, lineId: l.id, kind: l.kind, ref: b.ref });
}

async function failForInventory(c, b, payment) {
  await c.query(`update bookings set status='cancelled', cancelled_at=now(), updated_at=now() where id=$1`, [b.id]);
  await c.query(`update booking_lines set status='cancelled' where booking_id=$1`, [b.id]);
  await c.query(`update inventory_claims set status='released', hold_expires_at=null where booking_line_id in (select id from booking_lines where booking_id=$1) and status in ('held','confirmed')`, [b.id]);
  await c.query(`insert into refunds (booking_id, amount_paise, reason) values ($1,$2,'inventory_lost_during_payment')`, [b.id, payment.amount_paise]);
  await emit(c, 'booking.failed', b.id, { bookingId: b.id, userId: b.user_id, reason: 'inventory_lost' });
}

// ───────────────────────── trips ─────────────────────────

const LINE_SQL = `
  select bl.*, l.name as listing_name, l.attrs as listing_attrs, l.cancel_policy, l.deposit_paise,
         o.name as outlet_name, o.address, o.area, o.lat, o.lng, o.phone as outlet_phone, o.check_in_time, o.check_out_time,
         u.label as unit_label, d.status as deposit_status, d.amount_paise as deposit_amount, d.release_after
    from booking_lines bl
    join listings l on l.id = bl.listing_id
    join outlets o on o.id = bl.outlet_id
    left join units u on u.id = bl.unit_id
    left join deposits d on d.booking_line_id = bl.id`;

const lineView = (r) => ({
  id: r.id,
  kind: r.kind,
  status: r.status,
  name: r.listing_name,
  outlet: { id: r.outlet_id, name: r.outlet_name, address: r.address, area: r.area, lat: r.lat, lng: r.lng, phone: r.outlet_phone },
  startDate: r.start_date,
  endDate: r.end_date,
  qty: r.qty,
  pricePaise: r.price_paise,
  taxPaise: r.tax_paise,
  checkInTime: r.kind === 'room' ? r.check_in_time : undefined,
  checkOutTime: r.kind === 'room' ? r.check_out_time : undefined,
  // Bikes show a model until a unit is bound at handover.
  vehiclePlate: r.kind === 'bike' ? r.unit_label ?? null : undefined,
  passToken: ['room', 'parking'].includes(r.kind) && ['confirmed', 'active'].includes(r.status) ? makePassToken(env.PASS_SECRET, r.id) : undefined,
  deposit: r.deposit_amount ? { amountPaise: r.deposit_amount, status: r.deposit_status, releaseAfter: r.release_after } : undefined,
});

const bookingView = (b, lines) => ({
  id: b.id,
  ref: b.ref,
  status: b.status,
  adults: b.adults,
  startDate: b.start_date,
  endDate: b.end_date,
  subtotalPaise: b.subtotal_paise,
  discountPaise: b.discount_paise,
  totalPaise: b.total_paise,
  currency: 'INR',
  leadTraveller: b.lead_traveller,
  vehicleNumber: b.vehicle_number,
  paymentDueAt: b.status === 'pending_payment' ? b.payment_due_at : undefined,
  createdAt: b.created_at,
  lines: lines.map(lineView),
});

export async function getTrip(userId, idOrRef) {
  const b = await q1(pool, `select * from bookings where user_id=$1 and (id::text=$2 or ref=$2)`, [userId, String(idOrRef)]);
  if (!b) throw notFound('Booking');
  const lines = await q(pool, `${LINE_SQL} where bl.booking_id=$1 order by bl.created_at`, [b.id]);
  return bookingView(b, lines);
}

const TAB_SQL = {
  upcoming: `b.status in ('confirmed','partially_cancelled') and b.start_date > $2::date and not exists (select 1 from booking_lines x where x.booking_id=b.id and x.status='active')`,
  active: `b.status in ('confirmed','partially_cancelled') and (b.start_date <= $2::date and b.end_date >= $2::date or exists (select 1 from booking_lines x where x.booking_id=b.id and x.status='active'))`,
  past: `(b.status in ('completed','cancelled') or (b.status in ('confirmed','partially_cancelled') and b.end_date < $2::date))`,
};

export async function listTrips(userId, { tab, cursor, limit }) {
  const { t, i } = decodeKeyset(cursor);
  const rows = await q(
    pool,
    `select b.* from bookings b
      where b.user_id=$1 and ${TAB_SQL[tab]} and ${keysetWhere('b', 3, 4)}
      order by b.created_at desc, b.id desc limit $5`,
    [userId, todayIST(), t, i, limit + 1],
  );
  const { items, nextCursor } = keysetPage(rows, limit);
  const lines = items.length ? await q(pool, `${LINE_SQL} where bl.booking_id = any($1::uuid[]) order by bl.created_at`, [items.map((b) => b.id)]) : [];
  return { items: items.map((b) => bookingView(b, lines.filter((l) => l.booking_id === b.id))), nextCursor };
}

// ───────────────────────── cancel ─────────────────────────

const DEFAULT_POLICY = { room: { freeHoursBefore: 24, lateRefundBps: 0 }, bike: { freeHoursBefore: 6, lateRefundBps: 0 }, parking: { freeHoursBefore: 0, lateRefundBps: 0 } };

async function planCancellation(db, booking, lineIds) {
  const all = await q(
    db,
    `select bl.*, l.cancel_policy,
            extract(epoch from ((case when bl.kind='room' then bl.start_date + o.check_in_time else bl.start_date::timestamp end) at time zone 'Asia/Kolkata') - now())/3600 as hours_to_start
       from booking_lines bl join listings l on l.id = bl.listing_id join outlets o on o.id = bl.outlet_id
      where bl.booking_id=$1 order by bl.created_at`,
    [booking.id],
  );
  const chosen = all.filter((l) => lineIds.includes(l.id));
  if (chosen.length !== lineIds.length) throw notFound('Booking line');

  const lines = chosen.map((l) => {
    if (l.status !== 'confirmed') return { lineId: l.id, kind: l.kind, cancellable: false, refundPaise: 0, reason: l.status === 'active' ? 'IN_USE' : 'ALREADY_CLOSED' };
    const policy = { ...DEFAULT_POLICY[l.kind], ...(l.cancel_policy ?? {}) };
    const free = Number(l.hours_to_start) >= policy.freeHoursBefore;
    const bps = free ? 10_000 : policy.lateRefundBps;
    return { lineId: l.id, kind: l.kind, cancellable: true, refundBps: bps, refundPaise: Math.round((l.price_paise * bps) / 10_000), pricePaise: l.price_paise, free };
  });

  const cancellable = lines.filter((l) => l.cancellable);
  const staying = all.filter((l) => !['cancelled'].includes(l.status) && !cancellable.some((c) => c.lineId === l.id));
  // Losing a part of the bundle takes the bundle saving back.
  const bundleLost = booking.discount_paise > 0 && cancellable.length > 0 && new Set(staying.map((l) => l.kind)).size < 3;
  const reversal = bundleLost ? booking.discount_paise : 0;
  const gross = cancellable.reduce((s, l) => s + l.refundPaise, 0);

  return { lines, bundleReversalPaise: reversal, totalRefundPaise: Math.max(0, gross - reversal), allLinesWillClose: staying.length === 0, _all: all };
}

const publicPlan = ({ _all, ...rest }) => rest;

export async function cancelPreview(userId, bookingId, lineIds) {
  const b = await q1(pool, 'select * from bookings where id=$1 and user_id=$2', [bookingId, userId]);
  if (!b) throw notFound('Booking');
  return publicPlan(await planCancellation(pool, b, lineIds));
}

export async function cancel(userId, bookingId, { lineIds, reason, note }) {
  const result = await tx(async (c) => {
    const b = await q1(c, 'select * from bookings where id=$1 and user_id=$2 for update', [bookingId, userId]);
    if (!b) throw notFound('Booking');
    if (!['confirmed', 'partially_cancelled'].includes(b.status)) throw conflict('BOOKING_NOT_CANCELLABLE', 'This booking cannot be cancelled');

    const plan = await planCancellation(c, b, lineIds);
    const doomed = plan.lines.filter((l) => l.cancellable);
    if (doomed.length === 0) throw conflict('LINE_NOT_CANCELLABLE', 'None of the chosen services can be cancelled now');

    const meta = new Map(plan._all.map((l) => [l.id, l]));
    const partners = new Map((await q(c, `select bl.id, o.partner_id from booking_lines bl join outlets o on o.id=bl.outlet_id where bl.booking_id=$1`, [b.id])).map((r) => [r.id, r.partner_id]));
    const entries = [];
    let revenueShare = 0;

    for (const d of doomed) {
      const line = meta.get(d.lineId);
      await c.query(`update booking_lines set status='cancelled' where id=$1`, [d.lineId]);
      await c.query(`update inventory_claims set status='released' where booking_line_id=$1 and status in ('held','confirmed')`, [d.lineId]);
      await c.query(`update deposits set status='released', released_at=now() where booking_line_id=$1 and status in ('pending','authorised')`, [d.lineId]);

      // Reverse the ledger in the same proportion as the refund.
      const net = line.price_paise - line.commission_paise;
      const netShare = line.price_paise ? Math.round((net * d.refundPaise) / line.price_paise) : 0;
      if (netShare > 0) entries.push({ account: account.partner(partners.get(d.lineId)), direction: 'debit', amount: netShare });
      revenueShare += d.refundPaise - netShare;
    }
    const gatewayOut = plan.totalRefundPaise;
    entries.push({ account: account.revenue, direction: 'debit', amount: revenueShare });
    entries.push({ account: account.gateway, direction: 'credit', amount: gatewayOut });
    if (plan.bundleReversalPaise > 0) {
      entries.push({ account: account.promo, direction: 'credit', amount: Math.min(plan.bundleReversalPaise, plan.lines.reduce((s, l) => s + (l.refundPaise ?? 0), 0)) });
    }
    // The credit side must equal the debit side even when the reversal exceeded the refund.
    const debit = entries.filter((e) => e.direction === 'debit').reduce((s, e) => s + e.amount, 0);
    const credit = entries.filter((e) => e.direction === 'credit').reduce((s, e) => s + e.amount, 0);
    if (debit !== credit) entries.push({ account: account.revenue, direction: debit > credit ? 'credit' : 'debit', amount: Math.abs(debit - credit) });
    await post(c, { bookingId: b.id, memo: `Cancellation ${b.ref}`, entries });

    const open = await q1(c, `select count(*)::int as n from booking_lines where booking_id=$1 and status not in ('cancelled')`, [b.id]);
    await c.query(
      `update bookings set status=$2, discount_paise = case when $3 then 0 else discount_paise end, cancelled_at = case when $2='cancelled' then now() else cancelled_at end, updated_at=now() where id=$1`,
      [b.id, open.n === 0 ? 'cancelled' : 'partially_cancelled', plan.bundleReversalPaise > 0],
    );

    let refundId = null;
    if (plan.totalRefundPaise > 0) {
      const r = await q1(c, `insert into refunds (booking_id, amount_paise, reason, created_by) values ($1,$2,$3,$4) returning id`, [b.id, plan.totalRefundPaise, `guest_cancel:${reason}${note ? ` (${note.slice(0, 200)})` : ''}`, userId]);
      refundId = r.id;
    }
    await emit(c, 'booking.cancelled', b.id, { bookingId: b.id, ref: b.ref, userId, refundPaise: plan.totalRefundPaise, lineIds: doomed.map((d) => d.lineId) });
    return { plan: publicPlan(plan), refundId };
  });
  return { ...result.plan, refundId: result.refundId };
}

// ───────────────────────── extend ─────────────────────────

async function planExtension(db, userId, bookingId, extensions) {
  const b = await q1(db, `select * from bookings where id=$1 and user_id=$2`, [bookingId, userId]);
  if (!b) throw notFound('Booking');
  if (!['confirmed', 'partially_cancelled'].includes(b.status)) throw conflict('BOOKING_NOT_EXTENDABLE', 'This booking cannot be extended');

  const out = [];
  for (const e of extensions) {
    const line = await q1(db, `select bl.*, l.id as lid, l.kind as lkind, l.base_rate_paise, l.capacity from booking_lines bl join listings l on l.id=bl.listing_id where bl.id=$1 and bl.booking_id=$2`, [e.lineId, bookingId]);
    if (!line) throw notFound('Booking line');
    if (!['confirmed', 'active'].includes(line.status)) throw conflict('LINE_NOT_EXTENDABLE', 'This service is already closed');
    if (e.newEndDate <= line.end_date) throw unprocessable('NOT_AN_EXTENSION', 'The new end date must be after the current one', { field: 'newEndDate' });

    const listing = { id: line.lid, kind: line.lkind, base_rate_paise: line.base_rate_paise, capacity: line.capacity };
    const free = await remaining(db, listing, line.end_date, e.newEndDate);
    let available = free >= line.qty;
    if (available && line.unit_id) {
      const clash = await q1(db, `select 1 as x from inventory_claims where unit_id=$1 and status in ('held','confirmed') and during && daterange($2::date,$3::date,'[)') limit 1`, [line.unit_id, line.end_date, e.newEndDate]);
      available = !clash;
    }
    const price = await priceListing(db, listing, { startDate: line.end_date, endDate: e.newEndDate, qty: line.qty });
    const bps = await commissionBps(db, line.kind);
    out.push({ line, listing, newEndDate: e.newEndDate, extraDays: price.days, pricePaise: price.totalPaise, taxPaise: price.taxPaise, commissionPaise: commission(price.totalPaise, bps), available });
  }
  return { booking: b, items: out, differencePaise: out.reduce((s, i) => s + i.pricePaise, 0) };
}

export async function extend(userId, bookingId, { lines, preview }) {
  const plan = await planExtension(pool, userId, bookingId, lines);
  const view = {
    lines: plan.items.map((i) => ({ lineId: i.line.id, kind: i.line.kind, currentEndDate: i.line.end_date, newEndDate: i.newEndDate, extraDays: i.extraDays, extraPaise: i.pricePaise, available: i.available })),
    differencePaise: plan.differencePaise,
    newBookingTotalPaise: plan.booking.total_paise + plan.differencePaise,
    depositUnchanged: true,
  };
  if (preview) return view;
  const blocked = plan.items.find((i) => !i.available);
  if (blocked) throw conflict('UNIT_UNAVAILABLE', 'One of the services is not free on the extra days', { details: { lineId: blocked.line.id } });

  return tx(async (c) => {
    const held = [];
    for (const i of plan.items) {
      const listing = await lockListing(c, i.listing.id);
      const claim = await createHold(c, { listing, userId, startDate: i.line.end_date, endDate: i.newEndDate, qty: i.line.qty });
      await c.query(`update inventory_claims set hold_expires_at = now() + make_interval(mins => $2), unit_id = $3 where id=$1`, [claim.id, env.PAYMENT_WINDOW_MINUTES, i.line.unit_id ?? null]);
      held.push({ lineId: i.line.id, newEndDate: i.newEndDate, pricePaise: i.pricePaise, taxPaise: i.taxPaise, commissionPaise: i.commissionPaise, claimId: claim.id });
    }
    const order = await gateway.createOrder({ amountPaise: plan.differencePaise, receipt: `${plan.booking.ref}-X`, notes: { bookingId, purpose: 'extend' } });
    const pay = await q1(c, `insert into payments (booking_id, purpose, provider, provider_order_id, amount_paise, meta) values ($1,'extend',$2,$3,$4,$5) returning *`, [bookingId, gateway.name, order.orderId, plan.differencePaise, JSON.stringify({ lines: held })]);
    return { ...view, payment: { paymentId: pay.id, provider: pay.provider, orderId: pay.provider_order_id, amountPaise: pay.amount_paise, keyId: order.keyId } };
  });
}

async function applyExtension(c, payment) {
  const b = await q1(c, 'select * from bookings where id=$1 for update', [payment.booking_id]);
  const items = payment.meta.lines;
  const payable = new Map();
  let commissionTotal = 0;

  for (const i of items) {
    const line = await q1(c, `select bl.*, o.partner_id from booking_lines bl join outlets o on o.id=bl.outlet_id where bl.id=$1 for update of bl`, [i.lineId]);
    const claim = await q1(c, `select status from inventory_claims where id=$1`, [i.claimId]);
    if (claim.status === 'held') await confirmClaim(c, i.claimId, i.lineId);
    else {
      await c.query(`insert into refunds (booking_id, amount_paise, reason) values ($1,$2,'extension_hold_lapsed')`, [b.id, i.pricePaise]);
      await emit(c, 'payment.orphaned', b.id, { bookingId: b.id, amountPaise: i.pricePaise });
      continue;
    }
    await c.query(`update booking_lines set end_date=$2, price_paise = price_paise + $3, tax_paise = tax_paise + $4, commission_paise = commission_paise + $5 where id=$1`, [i.lineId, i.newEndDate, i.pricePaise, i.taxPaise, i.commissionPaise]);
    payable.set(line.partner_id, (payable.get(line.partner_id) ?? 0) + i.pricePaise - i.commissionPaise);
    commissionTotal += i.commissionPaise;
  }
  const paid = items.reduce((s, i) => s + i.pricePaise, 0);
  await c.query(`update bookings set end_date = greatest(end_date, (select max(end_date) from booking_lines where booking_id=$1)), subtotal_paise = subtotal_paise + $2, total_paise = total_paise + $2, updated_at=now() where id=$1`, [b.id, paid]);
  await post(c, {
    bookingId: b.id,
    memo: `Extension ${b.ref}`,
    entries: [
      { account: account.gateway, direction: 'debit', amount: payment.amount_paise },
      ...[...payable].map(([pid, amount]) => ({ account: account.partner(pid), direction: 'credit', amount })),
      { account: account.revenue, direction: 'credit', amount: commissionTotal },
    ],
  });
  await emit(c, 'booking.extended', b.id, { bookingId: b.id, ref: b.ref, userId: b.user_id });
}

// ───────────────────────── expiry sweep (worker) ─────────────────────────

/** Expires bookings nobody paid for and frees their stock. */
export async function expireUnpaid(db = pool) {
  const rows = await q(db, `update bookings set status='expired', updated_at=now() where status='pending_payment' and payment_due_at < now() returning id`);
  for (const r of rows) {
    await db.query(`update booking_lines set status='cancelled' where booking_id=$1`, [r.id]);
    await db.query(`update inventory_claims set status='released', hold_expires_at=null where booking_line_id in (select id from booking_lines where booking_id=$1) and status = 'held'`, [r.id]);
  }
  return rows.length;
}

export { badRequest, releaseClaim };

/** Marks a booking completed once every service is finished or cancelled. */
export async function refreshBookingStatus(db, bookingId) {
  await db.query(
    `update bookings b set status = 'completed', updated_at = now()
      where b.id = $1 and b.status in ('confirmed','partially_cancelled')
        and not exists (select 1 from booking_lines x where x.booking_id = b.id and x.status in ('held','confirmed','active'))
        and exists (select 1 from booking_lines x where x.booking_id = b.id and x.status in ('completed','no_show'))`,
    [bookingId],
  );
}

/** Invoices, deposit state and fines for one trip, for the receipts screen. */
export async function receipts(userId, idOrRef) {
  const trip = await getTrip(userId, idOrRef);
  const letter = { room: 'S', bike: 'B', parking: 'P' };
  const fines = await q(
    pool,
    `select 'parking_overstay' as type, ps.overstay_paise as amount_paise, ps.exited_at as at from parking_sessions ps join booking_lines bl on bl.id = ps.booking_line_id where bl.booking_id = $1 and ps.overstay_paise > 0
     union all
     select 'damage_claim', dc.decided_amount, dc.decided_at from damage_claims dc join booking_lines bl on bl.id = dc.booking_line_id where bl.booking_id = $1 and dc.status = 'upheld'`,
    [trip.id],
  );
  return {
    bookingRef: trip.ref,
    invoices: trip.lines.filter((l) => l.status !== 'cancelled').map((l) => ({ lineId: l.id, number: `INV-${trip.ref.replace('-', '')}-${letter[l.kind]}`, kind: l.kind, name: l.name, amountPaise: l.pricePaise, taxPaise: l.taxPaise })),
    bundleSavingPaise: trip.discountPaise,
    totalPaise: trip.totalPaise,
    deposits: trip.lines.filter((l) => l.deposit).map((l) => ({ lineId: l.id, ...l.deposit })),
    fines,
  };
}
