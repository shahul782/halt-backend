import { logger } from '../../core/logger.js';
import { pool, q, q1, tx } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { conflict, forbidden, notFound, unprocessable } from '../../core/errors.js';
import { account, post } from '../../core/ledger.js';
import { emit } from '../../core/outbox.js';
import { decodeKeyset, keysetPage, keysetWhere } from '../../core/pagination.js';
import { todayIST } from '../../core/dates.js';
import { processRefund } from '../payments/service.js';
import { createPasswordLink } from '../auth/service.js';
import { refreshBookingStatus } from '../booking/service.js';

// ───────────────────────── command center ─────────────────────────

export async function overview() {
  const today = todayIST();
  const [row] = await q(
    pool,
    `select
       (select count(*)::int from booking_lines where status in ('confirmed','active') and start_date = $1::date) as arriving_today,
       (select count(*)::int from booking_lines where kind='bike' and status='active') as bikes_on_road,
       (select count(*)::int from booking_lines where kind='bike' and status='confirmed' and start_date <= $1::date) as handovers_due,
       (select count(*)::int from damage_claims where status='open') as open_claims,
       (select count(*)::int from partners where status='pending') as onboarding_queue,
       (select count(*)::int from documents where status='pending' and kind in ('id_proof','licence')) as documents_to_verify,
       (select count(*)::int from tickets where status in ('open','in_progress')) as open_tickets,
       (select coalesce(sum(amount_paise),0)::bigint from payments where status='captured' and (captured_at at time zone 'Asia/Kolkata')::date = $1::date) as collected_today_paise`,
    [today],
  );
  return { date: today, ...row };
}

/** Things that need a person now, newest first. */
export async function alerts() {
  const [outside, overdue, oldClaims, orphaned, deadEvents, webhookErrors] = await Promise.all([
    q(pool, `select count(*)::int as n from (select distinct on (unit_id) geofence_state from fleet_pings order by unit_id, recorded_at desc) x where geofence_state='outside'`),
    q(pool, `select bl.id, b.ref, bl.end_date from booking_lines bl join bookings b on b.id=bl.booking_id where bl.kind='bike' and bl.status='active' and bl.end_date < $1::date order by bl.end_date limit 50`, [todayIST()]),
    q(pool, `select id, amount_paise, created_at from damage_claims where status='open' and created_at < now() - interval '48 hours' order by created_at limit 50`),
    q(pool, `select id, booking_id, amount_paise from refunds where reason in ('payment_after_expiry','inventory_lost_during_payment','extension_hold_lapsed') and status='pending' limit 50`),
    q(pool, `select count(*)::int as n from outbox_events where dead`),
    q(pool, `select count(*)::int as n from webhook_events where error is not null and processed_at is null`),
  ]);
  return {
    bikesOutsideGeofence: outside[0].n,
    overdueReturns: overdue,
    claimsOpenOver48h: oldClaims,
    refundsNeedingReview: orphaned,
    deadOutboxEvents: deadEvents[0].n,
    failedWebhooks: webhookErrors[0].n,
  };
}

/** One search box for booking ref, phone, plate or business name. */
export async function search(term) {
  const like = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
  const [bookings, users, bikes, partners] = await Promise.all([
    q(pool, `select id, ref, status, start_date, total_paise from bookings where ref ilike $1 order by created_at desc limit 5`, [like]),
    q(pool, `select id, kind, phone, full_name from users where kind <> 'ops' and (phone like $1 or full_name ilike $1) limit 5`, [like]),
    q(pool, `select u.id, u.label, l.name as model from units u join listings l on l.id=u.listing_id where u.label ilike $1 limit 5`, [like]),
    q(pool, `select id, business_name, kind, status from partners where business_name ilike $1 limit 5`, [like]),
  ]);
  return { bookings, users, bikes, partners };
}

// ───────────────────────── onboarding and partners ─────────────────────────

export const onboardingQueue = () =>
  q(
    pool,
    `select p.id, p.kind, p.business_name, p.gstin, p.pan, p.bank, p.created_at, u.phone as owner_phone,
            (select count(*)::int from outlets o where o.partner_id = p.id) as outlets,
            (select jsonb_agg(jsonb_build_object('id', d.id, 'kind', d.kind, 'status', d.status)) from documents d where d.partner_id = p.id) as documents
       from partners p join users u on u.id = p.owner_user_id where p.status='pending' order by p.updated_at`,
  );

export async function decideOnboarding(req, partnerId, { decision, note }) {
  return tx(async (c) => {
    const before = await q1(c, `select * from partners where id=$1 and status='pending' for update`, [partnerId]);
    if (!before) throw notFound('Pending business');
    const status = decision === 'approve' ? 'approved' : 'rejected';
    if (status === 'rejected' && !note) throw unprocessable('NOTE_REQUIRED', 'Tell the partner what to fix', { field: 'note' });
    const after = await q1(c, `update partners set status=$2, review_note=$3, reviewed_by=$4, reviewed_at=now(), updated_at=now() where id=$1 returning *`, [partnerId, status, note ?? null, req.auth.userId]);
    if (status === 'approved') await c.query(`update documents set status='verified', verified_by=$2 where partner_id=$1 and status='pending'`, [partnerId, req.auth.userId]);
    await audit(c, req, { action: `onboarding.${decision}`, entity: 'partner', entityId: partnerId, before, after, reason: note });
    await emit(c, `onboarding.${status}`, partnerId, { partnerId, ownerUserId: before.owner_user_id, note });
    return { id: partnerId, status };
  });
}

export const listPartners = ({ status, kind }) =>
  q(
    pool,
    `select p.id, p.kind, p.business_name, p.status, p.created_at,
            (select count(*)::int from outlets o where o.partner_id=p.id) as outlets
       from partners p where ($1::text is null or p.status=$1) and ($2::text is null or p.kind=$2) order by p.created_at desc limit 200`,
    [status ?? null, kind ?? null],
  );

/** Suspends or reinstates a business. A suspended business drops out of search at once. */
export async function setPartnerStatus(req, partnerId, { status, reason }) {
  return tx(async (c) => {
    const before = await q1(c, 'select * from partners where id=$1 for update', [partnerId]);
    if (!before) throw notFound('Partner');
    if (!['approved', 'suspended'].includes(before.status)) throw conflict('NOT_LIVE', 'Only approved or suspended businesses can change here');
    const after = await q1(c, `update partners set status=$2, updated_at=now() where id=$1 returning *`, [partnerId, status]);
    await audit(c, req, { action: `partner.${status}`, entity: 'partner', entityId: partnerId, before, after, reason });
    return { id: partnerId, status };
  });
}

// ───────────────────────── bookings, overrides, refunds ─────────────────────────

export async function getBooking(idOrRef) {
  const b = await q1(pool, `select b.*, u.phone as user_phone from bookings b join users u on u.id=b.user_id where b.id::text=$1 or b.ref=$1`, [idOrRef]);
  if (!b) throw notFound('Booking');
  const [lines, payments, refunds, ledger, checks, deposits] = await Promise.all([
    q(pool, `select bl.*, l.name as listing_name, o.name as outlet_name, un.label as unit_label from booking_lines bl join listings l on l.id=bl.listing_id join outlets o on o.id=bl.outlet_id left join units un on un.id=bl.unit_id where bl.booking_id=$1 order by bl.created_at`, [b.id]),
    q(pool, 'select * from payments where booking_id=$1 order by created_at', [b.id]),
    q(pool, 'select * from refunds where booking_id=$1 order by created_at', [b.id]),
    q(pool, 'select * from ledger_entries where booking_id=$1 order by id', [b.id]),
    q(pool, `select h.* from handover_checks h join booking_lines bl on bl.id=h.booking_line_id where bl.booking_id=$1 order by h.recorded_at`, [b.id]),
    q(pool, `select d.* from deposits d join booking_lines bl on bl.id=d.booking_line_id where bl.booking_id=$1`, [b.id]),
  ]);
  return { booking: b, lines, payments, refunds, deposits, handoverChecks: checks, ledger };
}

const OVERRIDE_TARGETS = ['completed', 'no_show', 'cancelled'];

/** Manual status change with a mandatory reason. Money never moves here, use a refund for that. */
export async function overrideLine(req, bookingId, { lineId, status, reason }) {
  if (!OVERRIDE_TARGETS.includes(status)) throw unprocessable('STATUS_NOT_ALLOWED', `Status must be one of ${OVERRIDE_TARGETS.join(', ')}`);
  return tx(async (c) => {
    const before = await q1(c, 'select * from booking_lines where id=$1 and booking_id=$2 for update', [lineId, bookingId]);
    if (!before) throw notFound('Booking line');
    if (!['confirmed', 'active'].includes(before.status)) throw conflict('LINE_CLOSED', 'This service is already closed');
    const after = await q1(c, `update booking_lines set status=$2, checked_out_at = case when $2='completed' then now() else checked_out_at end where id=$1 returning *`, [lineId, status]);
    if (status !== 'completed') await c.query(`update inventory_claims set status='released' where booking_line_id=$1 and status='confirmed'`, [lineId]);
    await refreshBookingStatus(c, bookingId);
    await audit(c, req, { action: 'booking.override', entity: 'booking_line', entityId: lineId, before: { status: before.status }, after: { status: after.status }, reason });
    return { lineId, status };
  });
}

const REFUND_CAP = { support: 200_000, finance: Infinity, admin: Infinity, onboarding: 0 };

/** Goodwill or policy refund. Support is capped, finance and admin are not. The platform bears the cost. */
export async function createRefund(req, { bookingId, lineId, amountPaise, reason }) {
  if (amountPaise > (REFUND_CAP[req.auth.role] ?? 0)) throw forbidden('REFUND_ABOVE_LIMIT', 'This amount needs a finance approver');
  const refundId = await tx(async (c) => {
    const b = await q1(c, 'select * from bookings where id=$1 for update', [bookingId]);
    if (!b) throw notFound('Booking');
    const sums = await q1(
      c,
      `select (select coalesce(sum(amount_paise),0)::int from payments where booking_id=$1 and status='captured') as paid,
              (select coalesce(sum(amount_paise),0)::int from refunds where booking_id=$1 and status <> 'failed') as refunded`,
      [bookingId],
    );
    if (amountPaise > sums.paid - sums.refunded) throw conflict('REFUND_EXCEEDS_PAID', 'This is more than is left to refund', { details: { refundablePaise: sums.paid - sums.refunded } });
    const r = await q1(c, `insert into refunds (booking_id, booking_line_id, amount_paise, reason, created_by) values ($1,$2,$3,$4,$5) returning *`, [bookingId, lineId ?? null, amountPaise, `ops:${reason}`, req.auth.userId]);
    await post(c, { bookingId, lineId: lineId ?? null, memo: `Ops refund ${b.ref}`, entries: [{ account: account.revenue, direction: 'debit', amount: amountPaise }, { account: account.gateway, direction: 'credit', amount: amountPaise }] });
    await audit(c, req, { action: 'refund.create', entity: 'booking', entityId: bookingId, after: r, reason });
    return r.id;
  });
  await processRefund(refundId).catch((err) => logger.warn({ err, refundId }, 'ops refund: gateway attempt failed, worker will retry')); // the worker retries if the gateway is slow
  return { refundId };
}

// ───────────────────────── pricing ─────────────────────────

export const listPricingRules = () => q(pool, 'select * from pricing_rules order by active desc, created_at desc');

export async function createPricingRule(req, r) {
  const row = await q1(pool, `insert into pricing_rules (kind, listing_kind, value_bps, value_paise, starts_on, ends_on, created_by) values ($1,$2,$3,$4,coalesce($5::date,current_date),$6,$7) returning *`, [r.kind, r.listingKind ?? null, r.valueBps ?? null, r.valuePaise ?? null, r.startsOn ?? null, r.endsOn ?? null, req.auth.userId]);
  await audit(pool, req, { action: 'pricing.create', entity: 'pricing_rule', entityId: row.id, after: row, reason: r.reason });
  return row;
}

export async function updatePricingRule(req, id, p) {
  const before = await q1(pool, 'select * from pricing_rules where id=$1', [id]);
  if (!before) throw notFound('Pricing rule');
  const after = await q1(pool, `update pricing_rules set value_bps=coalesce($2,value_bps), value_paise=coalesce($3,value_paise), ends_on=coalesce($4,ends_on), active=coalesce($5,active) where id=$1 returning *`, [id, p.valueBps ?? null, p.valuePaise ?? null, p.endsOn ?? null, p.active ?? null]);
  await audit(pool, req, { action: 'pricing.update', entity: 'pricing_rule', entityId: id, before, after, reason: p.reason });
  return after;
}

// ───────────────────────── ledger and payouts ─────────────────────────

export async function listLedger({ account: acct, bookingId, before, limit }) {
  const rows = await q(pool, `select * from ledger_entries where ($1::text is null or account=$1) and ($2::uuid is null or booking_id=$2) and ($3::bigint is null or id < $3) order by id desc limit $4`, [acct ?? null, bookingId ?? null, before ?? null, limit + 1]);
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  return { items, nextBefore: more ? items.at(-1).id : null };
}

export const ledgerTxn = (txnId) => q(pool, 'select * from ledger_entries where txn_id=$1 order by id', [txnId]);

/** Partner balances: what we owe each business right now, from the ledger. */
export const partnerBalances = () =>
  q(
    pool,
    `select pl.partner_id, p.business_name, pl.owed_paise
       from (select substring(account from 17)::uuid as partner_id,
                    sum(case direction when 'credit' then amount_paise else -amount_paise end)::bigint as owed_paise
               from ledger_entries where account like 'partner_payable:%' group by 1) pl
       join partners p on p.id = pl.partner_id
      order by pl.owed_paise desc`,
  );

/** Builds payout rows for every approved partner for a period of completed services. Safe to repeat. */
export async function generatePayouts(req, { periodStart, periodEnd }) {
  return tx(async (c) => {
    const rows = await q(
      c,
      `insert into payouts (partner_id, period_start, period_end, gross_paise, commission_paise, adjustments_paise, net_paise)
       select p.id, $1::date, $2::date, g.gross, g.commission, coalesce(adj.amount,0), g.gross - g.commission + coalesce(adj.amount,0)
         from partners p
         join lateral (select coalesce(sum(bl.price_paise),0)::bigint as gross, coalesce(sum(bl.commission_paise),0)::bigint as commission
                         from booking_lines bl join outlets o on o.id=bl.outlet_id
                        where o.partner_id=p.id and bl.status='completed' and (bl.checked_out_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date) g on true
         left join lateral (select sum(dc.decided_amount)::bigint as amount from damage_claims dc
                             where dc.partner_id=p.id and dc.status='upheld' and (dc.decided_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date) adj on true
        where p.status='approved' and (g.gross > 0 or coalesce(adj.amount,0) > 0)
       on conflict (partner_id, period_start, period_end) do nothing
       returning id`,
      [periodStart, periodEnd],
    );
    await audit(c, req, { action: 'payouts.generate', entity: 'payout', after: { periodStart, periodEnd, created: rows.length } });
    return { created: rows.length };
  });
}

export const listPayouts = ({ status }) =>
  q(pool, `select po.*, p.business_name from payouts po join partners p on p.id=po.partner_id where ($1::text is null or po.status=$1) order by po.period_end desc, p.business_name limit 200`, [status ?? null]);

export async function releasePayout(req, id) {
  return tx(async (c) => {
    const p = await q1(c, `select * from payouts where id=$1 and status in ('pending','held') for update`, [id]);
    if (!p) throw notFound('Payout awaiting release');
    if (p.net_paise > 0) {
      await post(c, { memo: `Payout ${p.id}`, entries: [{ account: account.partner(p.partner_id), direction: 'debit', amount: p.net_paise }, { account: account.gateway, direction: 'credit', amount: p.net_paise }] });
    }
    const after = await q1(c, `update payouts set status='released', released_at=now(), released_by=$2, held_reason=null where id=$1 returning *`, [id, req.auth.userId]);
    await audit(c, req, { action: 'payout.release', entity: 'payout', entityId: id, before: p, after });
    await emit(c, 'payout.released', id, { payoutId: id, partnerId: p.partner_id, netPaise: p.net_paise });
    return after;
  });
}

export async function holdPayout(req, id, reason) {
  const after = await q1(pool, `update payouts set status='held', held_reason=$2 where id=$1 and status='pending' returning *`, [id, reason]);
  if (!after) throw notFound('Pending payout');
  await audit(pool, req, { action: 'payout.hold', entity: 'payout', entityId: id, after, reason });
  return after;
}

// ───────────────────────── two-person approvals (immobilise) ─────────────────────────

export async function requestImmobilise(req, unitId, reason) {
  const unit = await q1(pool, 'select id from units where id=$1', [unitId]);
  if (!unit) throw notFound('Unit');
  const row = await q1(pool, `insert into approval_requests (action, payload, reason, requested_by) values ('fleet.immobilise',$1,$2,$3) returning *`, [JSON.stringify({ unitId }), reason, req.auth.userId]);
  await audit(pool, req, { action: 'approval.request', entity: 'unit', entityId: unitId, after: row, reason });
  return row;
}

export const listApprovals = () => q(pool, `select a.*, u.email as requested_by_email from approval_requests a join users u on u.id=a.requested_by where a.status='pending' order by a.created_at`);

export async function decideApproval(req, id, decision) {
  return tx(async (c) => {
    const a = await q1(c, `select * from approval_requests where id=$1 and status='pending' for update`, [id]);
    if (!a) throw notFound('Pending request');
    if (a.requested_by === req.auth.userId) throw forbidden('SECOND_APPROVER_REQUIRED', 'A different person must approve this');
    await c.query(`update approval_requests set status=$2, decided_by=$3, decided_at=now() where id=$1`, [id, decision === 'approve' ? 'approved' : 'rejected', req.auth.userId]);
    if (decision === 'approve' && a.action === 'fleet.immobilise') {
      await emit(c, 'fleet.immobilise', a.payload.unitId, { unitId: a.payload.unitId, approvalId: id });
    }
    await audit(c, req, { action: `approval.${decision}`, entity: 'approval_request', entityId: id, after: a });
    return { id, status: decision === 'approve' ? 'approved' : 'rejected' };
  });
}

// ───────────────────────── users, audit, documents, tickets, export ─────────────────────────

export const listOpsUsers = () => q(pool, `select id, email, full_name, role, status, created_at from users where kind='ops' order by created_at`);

export async function createOpsUser(req, { email, fullName, role }) {
  const row = await q1(pool, `insert into users (kind, email, full_name, role) values ('ops',$1,$2,$3) returning id, email, full_name, role, status`, [email, fullName, role]);
  await audit(pool, req, { action: 'ops_user.create', entity: 'user', entityId: row.id, after: row });
  // The new team member chooses their own password from this link.
  return { ...row, ...(await createPasswordLink(pool, row, 'invite')) };
}

export async function updateOpsUser(req, id, { role, status }) {
  if (id === req.auth.userId) throw forbidden('NOT_YOURSELF', 'Ask another admin to change your own access');
  const before = await q1(pool, `select id, email, role, status from users where id=$1 and kind='ops'`, [id]);
  if (!before) throw notFound('Ops user');
  const after = await q1(pool, `update users set role=coalesce($2,role), status=coalesce($3,status), updated_at=now() where id=$1 returning id, email, role, status`, [id, role ?? null, status ?? null]);
  if (status === 'suspended') await pool.query('update refresh_tokens set revoked_at=now() where user_id=$1 and revoked_at is null', [id]);
  await audit(pool, req, { action: 'ops_user.update', entity: 'user', entityId: id, before, after });
  return after;
}

export async function listAudit({ entity, entityId, actorId, before, limit }) {
  const rows = await q(
    pool,
    `select a.*, u.email as actor_email from audit_log a left join users u on u.id = a.actor_user_id
      where ($1::text is null or a.entity=$1) and ($2::text is null or a.entity_id=$2) and ($3::uuid is null or a.actor_user_id=$3) and ($4::bigint is null or a.id < $4)
      order by a.id desc limit $5`,
    [entity ?? null, entityId ?? null, actorId ?? null, before ?? null, limit + 1],
  );
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  return { items, nextBefore: more ? items.at(-1).id : null };
}

export const pendingDocuments = () =>
  q(pool, `select d.id, d.kind, d.created_at, d.expires_on, d.storage_key, u.phone, u.full_name from documents d join users u on u.id=d.owner_user_id where d.status='pending' and d.partner_id is null order by d.created_at limit 100`);

export async function listTickets({ status, cursor, limit }) {
  const { t, i } = decodeKeyset(cursor);
  const rows = await q(pool, `select tk.*, u.phone from tickets tk join users u on u.id=tk.user_id where ($4::text is null or tk.status=$4) and ${keysetWhere('tk', 1, 2)} order by tk.created_at desc, tk.id desc limit $3`, [t, i, limit + 1, status ?? null]);
  return keysetPage(rows, limit);
}

export async function updateTicket(req, id, { status, assignedTo }) {
  const row = await q1(pool, `update tickets set status=coalesce($2,status), assigned_to=coalesce($3,assigned_to), updated_at=now() where id=$1 returning *`, [id, status ?? null, assignedTo ?? null]);
  if (!row) throw notFound('Ticket');
  await audit(pool, req, { action: 'ticket.update', entity: 'ticket', entityId: id, after: { status, assignedTo } });
  return row;
}

/** Bookings between two dates as CSV. Guests are shown by reference only. */
export async function exportBookings(req, { from, to }) {
  const rows = await q(
    pool,
    `select b.ref, b.status, b.start_date, b.end_date, b.total_paise, b.discount_paise, b.created_at,
            (select string_agg(bl.kind || ':' || bl.status, ' ') from booking_lines bl where bl.booking_id=b.id) as services
       from bookings b where b.created_at >= $1::date and b.created_at < $2::date + 1 order by b.created_at limit 50000`,
    [from, to],
  );
  await audit(pool, req, { action: 'export.bookings', entity: 'booking', after: { from, to, rows: rows.length } });
  const cell = (v) => {
    const s = v instanceof Date ? v.toISOString() : String(v ?? '');
    return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  const head = ['Ref', 'Status', 'From', 'To', 'Total (INR)', 'Discount (INR)', 'Created', 'Services'];
  const body = rows.map((r) => [r.ref, r.status, r.start_date, r.end_date, (r.total_paise / 100).toFixed(2), (r.discount_paise / 100).toFixed(2), r.created_at, r.services]);
  return [head, ...body].map((r) => r.map(cell).join(',')).join('\n');
}
