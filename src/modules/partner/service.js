import { pool, q, q1, tx } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { conflict, forbidden, notFound, unprocessable } from '../../core/errors.js';
import { emit } from '../../core/outbox.js';
import { decodeKeyset, keysetPage, keysetWhere } from '../../core/pagination.js';
import { lockListing, remaining } from '../inventory/service.js';
import { createPasswordLink } from '../auth/service.js';

const LISTING_KIND = { hotel: 'room', bike_shop: 'bike', parking: 'parking' };

// ───────────────────────── onboarding ─────────────────────────

export async function startOnboarding(userId, { kind, businessName, gstin, pan, bank }) {
  return tx(async (c) => {
    const p = await q1(c, `insert into partners (kind, business_name, owner_user_id, gstin, pan, bank) values ($1,$2,$3,$4,$5,$6) returning *`, [kind, businessName, userId, gstin ?? null, pan ?? null, JSON.stringify(bank ?? {})]);
    await c.query(`insert into partner_staff (partner_id, user_id, role) values ($1,$2,'owner')`, [p.id, userId]);
    await c.query(`update users set full_name = coalesce(full_name, $2) where id=$1`, [userId, businessName]);
    return p;
  });
}

export async function updateOnboarding(partner, patch) {
  if (!['draft', 'rejected'].includes(partner.status)) throw conflict('LOCKED_FOR_REVIEW', 'Details cannot change while under review or after approval');
  return q1(
    pool,
    `update partners set business_name = coalesce($2, business_name), gstin = coalesce($3, gstin), pan = coalesce($4, pan),
                         bank = coalesce($5::jsonb, bank), updated_at = now() where id=$1 returning *`,
    [partner.id, patch.businessName ?? null, patch.gstin ?? null, patch.pan ?? null, patch.bank ? JSON.stringify(patch.bank) : null],
  );
}

export async function onboardingStatus(partnerId) {
  const p = await q1(pool, 'select id, kind, business_name, status, review_note, bank from partners where id=$1', [partnerId]);
  const [docs, outlets, listings] = await Promise.all([
    q(pool, `select kind, status from documents where partner_id=$1`, [partnerId]),
    q1(pool, 'select count(*)::int as n from outlets where partner_id=$1', [partnerId]),
    q1(pool, `select count(*)::int as n from listings l join outlets o on o.id=l.outlet_id where o.partner_id=$1`, [partnerId]),
  ]);
  const has = (k) => docs.some((d) => d.kind === k && d.status !== 'rejected');
  return {
    partner: { id: p.id, kind: p.kind, businessName: p.business_name, status: p.status, reviewNote: p.review_note },
    checklist: {
      panDocument: has('kyc_pan'),
      bankDocument: has('kyc_bank'),
      bankDetails: Boolean(p.bank?.ifsc && p.bank?.last4),
      outlet: outlets.n > 0,
      listing: listings.n > 0,
    },
    documents: docs,
  };
}

export async function submitOnboarding(partner) {
  if (!['draft', 'rejected'].includes(partner.status)) throw conflict('ALREADY_SUBMITTED', 'This business was already submitted');
  const s = await onboardingStatus(partner.id);
  const missing = Object.entries(s.checklist).filter(([, ok]) => !ok).map(([k]) => k);
  if (missing.length) throw unprocessable('ONBOARDING_INCOMPLETE', 'Finish the checklist before submitting', { details: { missing } });
  await tx(async (c) => {
    await c.query(`update partners set status='pending', review_note=null, updated_at=now() where id=$1`, [partner.id]);
    await emit(c, 'onboarding.submitted', partner.id, { partnerId: partner.id });
  });
  return { status: 'pending' };
}

// ───────────────────────── outlets ─────────────────────────

export const listOutlets = (req) =>
  q(
    pool,
    `select o.* from outlets o where o.partner_id=$1 ${req.partner.outletIds.length ? 'and o.id = any($2::uuid[])' : ''} order by o.created_at`,
    req.partner.outletIds.length ? [req.partner.id, req.partner.outletIds] : [req.partner.id],
  );

export async function createOutlet(partner, body) {
  return q1(
    pool,
    `insert into outlets (partner_id, kind, name, description, address, area, lat, lng, phone, check_in_time, check_out_time, rules)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10::time,'12:00'),coalesce($11::time,'11:00'),$12) returning *`,
    [partner.id, partner.kind, body.name, body.description ?? null, body.address, body.area, body.lat ?? null, body.lng ?? null, body.phone ?? null, body.checkInTime ?? null, body.checkOutTime ?? null, JSON.stringify(body.rules ?? {})],
  );
}

export async function updateOutlet(req, outletId, p) {
  const before = await q1(pool, 'select * from outlets where id=$1', [outletId]);
  const after = await q1(
    pool,
    `update outlets set name=coalesce($2,name), description=coalesce($3,description), address=coalesce($4,address), area=coalesce($5,area),
                       lat=coalesce($6,lat), lng=coalesce($7,lng), phone=coalesce($8,phone), check_in_time=coalesce($9::time,check_in_time),
                       check_out_time=coalesce($10::time,check_out_time), rules=coalesce($11::jsonb,rules), status=coalesce($12,status), updated_at=now()
      where id=$1 returning *`,
    [outletId, p.name ?? null, p.description ?? null, p.address ?? null, p.area ?? null, p.lat ?? null, p.lng ?? null, p.phone ?? null, p.checkInTime ?? null, p.checkOutTime ?? null, p.rules ? JSON.stringify(p.rules) : null, p.status ?? null],
  );
  await audit(pool, req, { action: 'outlet.update', entity: 'outlet', entityId: outletId, before, after });
  return after;
}

// ───────────────────────── listings, units, rates ─────────────────────────

export const listListings = (outletId) =>
  q(
    pool,
    `select l.*, (select count(*)::int from units u where u.listing_id=l.id and u.status='active') as active_units,
            (select count(*)::int from units u where u.listing_id=l.id) as total_units
       from listings l where l.outlet_id=$1 order by l.created_at`,
    [outletId],
  );

export async function createListing(req, outlet, b) {
  if (LISTING_KIND[outlet.kind] !== b.kind) throw unprocessable('KIND_MISMATCH', `A ${outlet.kind} outlet can only list ${LISTING_KIND[outlet.kind]} items`);
  if (b.kind === 'parking' && !b.capacity) throw unprocessable('CAPACITY_REQUIRED', 'Parking needs a capacity', { field: 'capacity' });
  const row = await q1(
    pool,
    `insert into listings (outlet_id, kind, name, description, attrs, base_rate_paise, capacity, max_adults, deposit_paise, cancel_policy)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [outlet.id, b.kind, b.name, b.description ?? null, JSON.stringify(b.attrs ?? {}), b.baseRatePaise, b.kind === 'parking' ? b.capacity : null, b.maxAdults ?? null, b.depositPaise ?? 0, JSON.stringify(b.cancelPolicy ?? {})],
  );
  await audit(pool, req, { action: 'listing.create', entity: 'listing', entityId: row.id, after: row });
  return row;
}

export async function updateListing(req, listingId, p) {
  const before = await ownListing(req, listingId);
  const after = await q1(
    pool,
    `update listings set name=coalesce($2,name), description=coalesce($3,description), attrs=coalesce($4::jsonb,attrs), base_rate_paise=coalesce($5,base_rate_paise),
                         capacity=coalesce($6,capacity), max_adults=coalesce($7,max_adults), deposit_paise=coalesce($8,deposit_paise),
                         cancel_policy=coalesce($9::jsonb,cancel_policy), active=coalesce($10,active), updated_at=now()
      where id=$1 returning *`,
    [listingId, p.name ?? null, p.description ?? null, p.attrs ? JSON.stringify(p.attrs) : null, p.baseRatePaise ?? null, before.kind === 'parking' ? p.capacity ?? null : null, p.maxAdults ?? null, p.depositPaise ?? null, p.cancelPolicy ? JSON.stringify(p.cancelPolicy) : null, p.active ?? null],
  );
  await audit(pool, req, { action: 'listing.update', entity: 'listing', entityId: listingId, before, after });
  return after;
}

/** A listing the caller's business owns and the caller may see. */
export async function ownListing(req, listingId, db = pool) {
  const row = await q1(db, `select l.*, o.partner_id from listings l join outlets o on o.id = l.outlet_id where l.id=$1`, [listingId]);
  if (!row || row.partner_id !== req.partner.id) throw notFound('Listing');
  const scoped = req.partner.outletIds;
  if (scoped.length && !scoped.includes(row.outlet_id)) throw forbidden('OUTLET_NOT_ALLOWED', 'You do not have access to this outlet');
  return row;
}

export const getRates = (listingId) => q(pool, 'select * from rate_rules where listing_id=$1 order by created_at', [listingId]);

/** Replaces the owner's rate rules in one go. */
export async function setRates(req, listingId, rules) {
  return tx(async (c) => {
    const before = await q(c, 'select * from rate_rules where listing_id=$1', [listingId]);
    await c.query('delete from rate_rules where listing_id=$1', [listingId]);
    for (const r of rules) {
      await c.query(`insert into rate_rules (listing_id, kind, weekdays, starts_on, ends_on, uplift_bps, min_days) values ($1,$2,$3,$4,$5,$6,$7)`, [listingId, r.kind, r.weekdays ?? null, r.startsOn ?? null, r.endsOn ?? null, r.upliftBps ?? null, r.minDays ?? null]);
    }
    const after = await q(c, 'select * from rate_rules where listing_id=$1', [listingId]);
    await audit(c, req, { action: 'rates.replace', entity: 'listing', entityId: listingId, before, after });
    return after;
  });
}

// units (rooms and bikes)
export const listUnits = (req, { listingId, outletId }) => {
  const scoped = req.partner.outletIds;
  return q(
    pool,
    `select u.*, l.name as model, o.id as outlet_id, o.name as outlet_name
       from units u join listings l on l.id=u.listing_id join outlets o on o.id=l.outlet_id
      where o.partner_id=$1 and ($2::uuid is null or l.id=$2) and ($3::uuid is null or o.id=$3)
        ${scoped.length ? 'and o.id = any($4::uuid[])' : ''}
      order by o.name, l.name, u.label`,
    scoped.length ? [req.partner.id, listingId ?? null, outletId ?? null, scoped] : [req.partner.id, listingId ?? null, outletId ?? null],
  );
};

export async function createUnit(req, { listingId, label, attrs }) {
  const l = await ownListing(req, listingId);
  if (l.kind === 'parking') throw unprocessable('NO_UNITS_FOR_PARKING', 'Parking is a pooled capacity, not individual units');
  const row = await q1(pool, `insert into units (listing_id, label, attrs) values ($1,$2,$3) returning *`, [listingId, label, JSON.stringify(attrs ?? {})]);
  await audit(pool, req, { action: 'unit.create', entity: 'unit', entityId: row.id, after: row });
  return row;
}

async function ownUnit(req, unitId, db = pool) {
  const u = await q1(db, `select u.*, l.outlet_id, o.partner_id from units u join listings l on l.id=u.listing_id join outlets o on o.id=l.outlet_id where u.id=$1`, [unitId]);
  if (!u || u.partner_id !== req.partner.id) throw notFound('Unit');
  if (req.partner.outletIds.length && !req.partner.outletIds.includes(u.outlet_id)) throw forbidden('OUTLET_NOT_ALLOWED', 'You do not have access to this outlet');
  return u;
}

export async function updateUnit(req, unitId, { label, status, attrs }) {
  const before = await ownUnit(req, unitId);
  if (status && status !== 'active') {
    const busy = await q1(pool, `select 1 as x from inventory_claims where unit_id=$1 and status in ('held','confirmed') and upper(during) > current_date limit 1`, [unitId]);
    if (busy) throw conflict('UNIT_HAS_BOOKINGS', 'This unit has upcoming bookings. Reassign them first');
  }
  const after = await q1(pool, `update units set label=coalesce($2,label), status=coalesce($3,status), attrs = case when $4::jsonb is null then attrs else attrs || $4::jsonb end where id=$1 returning *`, [unitId, label ?? null, status ?? null, attrs ? JSON.stringify(attrs) : null]);
  await audit(pool, req, { action: 'unit.update', entity: 'unit', entityId: unitId, before, after });
  return after;
}

/** Takes a bike out for maintenance. With `until`, the days are blocked on the calendar too. */
export async function logService(req, unitId, { note, from, until }) {
  const u = await ownUnit(req, unitId);
  return tx(async (c) => {
    await c.query(`update units set status='service' where id=$1`, [unitId]);
    if (from && until) {
      await c.query(`insert into inventory_claims (listing_id, unit_id, source, status, qty, during, reason) values ($1,$2,'block','confirmed',1,daterange($3::date,$4::date,'[)'),$5)`, [u.listing_id, unitId, from, until, note ?? 'service']);
    }
    await audit(c, req, { action: 'unit.service', entity: 'unit', entityId: unitId, reason: note });
    return { unitId, status: 'service' };
  });
}

// ───────────────────────── calendar ─────────────────────────

/** Per-day capacity, bookings and blocks for one listing over a date range. */
export async function calendar(listingId, from, to) {
  return q(
    pool,
    `select d::date::text as date,
            case when l.kind='parking' then l.capacity else (select count(*)::int from units u where u.listing_id=l.id and u.status='active') end as capacity,
            coalesce((select sum(c.qty) from inventory_claims c where c.listing_id=l.id and c.source <> 'block' and (c.status='confirmed' or (c.status='held' and c.hold_expires_at > now())) and c.during @> d::date),0)::int as booked,
            coalesce((select sum(c.qty) from inventory_claims c where c.listing_id=l.id and c.source = 'block' and c.status='confirmed' and c.during @> d::date),0)::int as blocked
       from listings l, generate_series($2::date, $3::date - 1, interval '1 day') d
      where l.id=$1 order by d`,
    [listingId, from, to],
  );
}

export async function createBlock(req, listingId, { startDate, endDate, qty, reason }) {
  return tx(async (c) => {
    const listing = await lockListing(c, listingId);
    const free = await remaining(c, listing, startDate, endDate);
    if (free < qty) throw conflict('BLOCK_EXCEEDS_FREE', 'Some of those days already have bookings', { details: { free } });
    const row = await q1(c, `insert into inventory_claims (listing_id, source, status, qty, during, reason) values ($1,'block','confirmed',$2,daterange($3::date,$4::date,'[)'),$5) returning id, during, qty, reason`, [listingId, qty, startDate, endDate, reason ?? null]);
    await audit(c, req, { action: 'calendar.block', entity: 'listing', entityId: listingId, after: row });
    return row;
  });
}

export async function removeBlock(req, listingId, blockId) {
  const r = await pool.query(`update inventory_claims set status='released' where id=$1 and listing_id=$2 and source='block' and status='confirmed'`, [blockId, listingId]);
  if (r.rowCount === 0) throw notFound('Block');
  await audit(pool, req, { action: 'calendar.unblock', entity: 'listing', entityId: listingId, after: { blockId } });
}

// ───────────────────────── staff ─────────────────────────

export const listStaff = (partnerId) =>
  q(pool, `select ps.user_id, ps.role, ps.outlet_ids, ps.created_at, u.full_name, u.phone from partner_staff ps join users u on u.id = ps.user_id where ps.partner_id=$1 and ps.removed_at is null order by ps.created_at`, [partnerId]);

export async function inviteStaff(req, { phone, email, fullName, role, outletIds }) {
  return tx(async (c) => {
    if (outletIds?.length) {
      const ok = await q(c, 'select id from outlets where id = any($1::uuid[]) and partner_id=$2', [outletIds, req.partner.id]);
      if (ok.length !== outletIds.length) throw notFound('Outlet');
    }
    if (email) {
      const clash = await q1(c, `select id from users where kind='partner' and email=$1 and phone is distinct from $2`, [email, phone]);
      if (clash) throw conflict('EMAIL_TAKEN', 'That email belongs to another account');
    }
    let user = await q1(c, `select * from users where kind='partner' and phone=$1`, [phone]);
    if (!user) user = await q1(c, `insert into users (kind, phone, email, full_name) values ('partner',$1,$2,$3) returning *`, [phone, email ?? null, fullName ?? null]);
    else if (email && !user.email) user = await q1(c, `update users set email=$2, updated_at=now() where id=$1 returning *`, [user.id, email]);

    await c.query(
      `insert into partner_staff (partner_id, user_id, role, outlet_ids) values ($1,$2,$3,$4)
       on conflict (partner_id, user_id) do update set role=excluded.role, outlet_ids=excluded.outlet_ids, removed_at=null`,
      [req.partner.id, user.id, role, outletIds ?? []],
    );
    await audit(c, req, { action: 'staff.invite', entity: 'user', entityId: user.id, after: { role, outletIds } });

    // With an email, the person gets a link to choose a password. Without one they sign in with the phone OTP.
    const link = user.email && !user.password_hash ? await createPasswordLink(c, user, 'invite') : {};
    return { userId: user.id, phone, email: user.email, role, outletIds: outletIds ?? [], ...link };
  });
}

async function guardOwner(c, partnerId, userId) {
  const m = await q1(c, 'select role from partner_staff where partner_id=$1 and user_id=$2 and removed_at is null', [partnerId, userId]);
  if (!m) throw notFound('Team member');
  if (m.role === 'owner') throw forbidden('OWNER_PROTECTED', 'The owner role cannot be changed or removed');
}

export async function changeStaff(req, userId, { role, outletIds }) {
  return tx(async (c) => {
    await guardOwner(c, req.partner.id, userId);
    const row = await q1(c, `update partner_staff set role=coalesce($3,role), outlet_ids=coalesce($4,outlet_ids) where partner_id=$1 and user_id=$2 returning user_id, role, outlet_ids`, [req.partner.id, userId, role ?? null, outletIds ?? null]);
    await audit(c, req, { action: 'staff.update', entity: 'user', entityId: userId, after: row });
    return row;
  });
}

export async function removeStaff(req, userId) {
  await tx(async (c) => {
    await guardOwner(c, req.partner.id, userId);
    await c.query('update partner_staff set removed_at=now() where partner_id=$1 and user_id=$2', [req.partner.id, userId]);
    await audit(c, req, { action: 'staff.remove', entity: 'user', entityId: userId });
  });
}

// ───────────────────────── bookings, fleet, money ─────────────────────────

/** Services booked at the caller's outlets. Guest contact details are limited to a first name and booking ref. */
export async function listBookings(scope, { status, kind, from, to, cursor, limit }) {
  const { t, i } = decodeKeyset(cursor);
  const sc = scope.at(8);
  const rows = await q(
    pool,
    `select bl.id, bl.created_at, bl.kind, bl.status, bl.start_date, bl.end_date, bl.qty, bl.price_paise, bl.commission_paise,
            b.ref, split_part(b.lead_traveller->>'fullName', ' ', 1) as guest_first_name, l.name as listing_name, o.name as outlet_name, u.label as unit_label
       from booking_lines bl join bookings b on b.id = bl.booking_id join listings l on l.id = bl.listing_id join outlets o on o.id = bl.outlet_id left join units u on u.id = bl.unit_id
      where bl.status <> 'held' and ${keysetWhere('bl', 1, 2)}
        and ($3::text is null or bl.status = $3) and ($4::text is null or bl.kind = $4)
        and ($5::date is null or bl.end_date >= $5) and ($6::date is null or bl.start_date <= $6)
        and ${sc.sql}
      order by bl.created_at desc, bl.id desc limit $7`,
    [t, i, status ?? null, kind ?? null, from ?? null, to ?? null, limit + 1, ...sc.params],
  );
  return keysetPage(rows, limit);
}

/** Last known position of every bike that is out on the road. */
export function fleetLive(scope) {
  const sc = scope.at(1);
  return q(
    pool,
    `select u.id as unit_id, u.label as plate, l.name as model, b.ref, fp.lat, fp.lng, fp.geofence_state, fp.immobilised, fp.recorded_at
       from booking_lines bl
       join units u on u.id = bl.unit_id
       join listings l on l.id = bl.listing_id
       join bookings b on b.id = bl.booking_id
       left join lateral (select lat, lng, geofence_state, immobilised, recorded_at from fleet_pings where unit_id = u.id order by recorded_at desc limit 1) fp on true
      where bl.kind = 'bike' and bl.status = 'active' and ${sc.sql}
      order by u.label`,
    sc.params,
  );
}

export const listPayouts = (partnerId) => q(pool, 'select * from payouts where partner_id=$1 order by period_end desc limit 60', [partnerId]);

export async function getPayout(partnerId, payoutId) {
  const p = await q1(pool, 'select * from payouts where id=$1 and partner_id=$2', [payoutId, partnerId]);
  if (!p) throw notFound('Payout');
  const lines = await payoutLines(partnerId, p.period_start, p.period_end);
  return { ...p, lines };
}

export const payoutLines = (partnerId, start, end) =>
  q(
    pool,
    `select bl.id, b.ref, bl.kind, l.name as item, bl.start_date, bl.end_date, bl.price_paise, bl.commission_paise, (bl.price_paise - bl.commission_paise) as net_paise
       from booking_lines bl join bookings b on b.id = bl.booking_id join listings l on l.id = bl.listing_id join outlets o on o.id = bl.outlet_id
      where o.partner_id=$1 and bl.status='completed' and (bl.checked_out_at at time zone 'Asia/Kolkata')::date between $2::date and $3::date
      order by bl.checked_out_at`,
    [partnerId, start, end],
  );

/** CSV statement for a payout. Cells are quoted and leading formula characters are neutralised. */
export async function payoutStatement(partnerId, payoutId) {
  const p = await getPayout(partnerId, payoutId);
  const cell = (v) => {
    const s = String(v ?? '');
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const head = ['Booking', 'Service', 'Item', 'From', 'To', 'Price (INR)', 'Commission (INR)', 'Net (INR)'];
  const rows = p.lines.map((l) => [l.ref, l.kind, l.item, l.start_date, l.end_date, (l.price_paise / 100).toFixed(2), (l.commission_paise / 100).toFixed(2), (l.net_paise / 100).toFixed(2)]);
  return [head, ...rows].map((r) => r.map(cell).join(',')).join('\n');
}
