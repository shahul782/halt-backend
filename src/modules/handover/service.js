import { logger } from '../../core/logger.js';
import { env } from '../../config/env.js';
import { pool, q, q1, tx } from '../../core/db.js';
import { conflict, notFound, unprocessable } from '../../core/errors.js';
import { account, post } from '../../core/ledger.js';
import { emit } from '../../core/outbox.js';
import { todayIST } from '../../core/dates.js';
import { gateway } from '../../adapters/payments.js';
import { requireOwned } from '../documents/service.js';
import { refreshBookingStatus } from '../booking/service.js';

/** Loads a bike line and checks it belongs to the caller's outlets. `scope` comes from outletScope(). */
async function bikeLine(db, lineId, scope) {
  const sc = scope.at(2);
  const line = await q1(
    db,
    `select bl.*, b.user_id, b.ref, l.deposit_paise, o.partner_id
       from booking_lines bl join bookings b on b.id = bl.booking_id join listings l on l.id = bl.listing_id join outlets o on o.id = bl.outlet_id
      where bl.id = $1 and bl.kind = 'bike' and ${sc.sql}
      for update of bl`,
    [lineId, ...sc.params],
  );
  if (!line) throw notFound('Bike booking');
  return line;
}

// ───────────────────────── shop side ─────────────────────────

/** Bikes due out or out on the road, today first. */
export function dueHandovers(scope) {
  const sc = scope.at(1);
  return q(
    pool,
    `select bl.id, bl.status, bl.start_date, bl.end_date, b.ref, b.lead_traveller, l.name as model, u.label as plate,
            (select status from documents d where d.owner_user_id = b.user_id and d.kind='licence' order by d.created_at desc limit 1) as licence_status,
            (select tourist_decision from handover_checks h where h.booking_line_id = bl.id and h.phase='handover') as tourist_decision
       from booking_lines bl join bookings b on b.id = bl.booking_id join listings l on l.id = bl.listing_id left join units u on u.id = bl.unit_id
      where bl.kind='bike' and bl.status in ('confirmed','active') and bl.start_date <= $${sc.params.length + 1}::date + 1 and ${sc.sql}
      order by bl.start_date, bl.created_at`,
    [...sc.params, todayIST()],
  );
}

/** Binds a specific bike to the booking. Blocked until the licence is verified. */
export async function assignUnit(lineId, unitId, scope) {
  return tx(async (c) => {
    const line = await bikeLine(c, lineId, scope);
    if (line.status !== 'confirmed') throw conflict('LINE_NOT_ASSIGNABLE', 'This booking is not waiting for a bike');

    const lic = await q1(c, `select status, expires_on from documents where owner_user_id=$1 and kind='licence' order by created_at desc limit 1`, [line.user_id]);
    if (!lic || lic.status !== 'verified') throw conflict('LICENCE_REQUIRED', 'The guest licence has not been verified yet');
    if (lic.expires_on && lic.expires_on < line.end_date) throw conflict('LICENCE_EXPIRES_BEFORE_RETURN', 'The licence expires before the bike is due back');

    const unit = await q1(c, `select * from units where id=$1 and listing_id=$2 and status='active'`, [unitId, line.listing_id]);
    if (!unit) throw unprocessable('UNIT_NOT_AVAILABLE', 'That bike is not available to assign');

    // The exclusion constraint rejects the update if this bike is already booked on those days.
    await c.query(`update inventory_claims set unit_id=$2 where booking_line_id=$1 and status='confirmed'`, [lineId, unitId]);
    await c.query('update booking_lines set unit_id=$2 where id=$1', [lineId, unitId]);
    return { lineId, unitId, plate: unit.label };
  });
}

/** Records the shop's condition check at handover or return. */
export async function recordCondition(lineId, phase, body, scope, actor) {
  return tx(async (c) => {
    const line = await bikeLine(c, lineId, scope);
    await requireOwned(c, actor.userId, body.photoIds);

    if (phase === 'handover') {
      if (line.status !== 'confirmed') throw conflict('LINE_NOT_HANDOVER_READY', 'This booking is not ready for handover');
      if (!line.unit_id) throw conflict('UNIT_NOT_ASSIGNED', 'Assign a bike before recording its condition');
    } else {
      if (line.status !== 'active') throw conflict('LINE_NOT_ON_ROAD', 'This bike has not been handed over');
    }

    const check = await q1(
      c,
      `insert into handover_checks (booking_line_id, phase, unit_id, photo_ids, odometer_km, fuel_level, helmet_ok, flagged_areas, note, recorded_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
      [lineId, phase, line.unit_id, body.photoIds, body.odometerKm ?? null, body.fuelLevel ?? null, body.helmetOk ?? null, body.flaggedAreas ?? [], body.note ?? null, actor.userId],
    );

    if (phase === 'handover') {
      await c.query(`update booking_lines set status='active', checked_in_at=now() where id=$1`, [lineId]);
      await emit(c, 'handover.recorded', lineId, { lineId, userId: line.user_id, ref: line.ref });
    } else {
      await c.query(`update booking_lines set status='completed', checked_out_at=now() where id=$1`, [lineId]);
      const clean = (body.flaggedAreas ?? []).length === 0;
      // A clean return starts the deposit release timer. A flagged one waits for a claim or a decision.
      if (clean) await c.query(`update deposits set release_after = now() + make_interval(hours => $2) where booking_line_id=$1 and status='authorised'`, [lineId, env.DEPOSIT_RELEASE_HOURS]);
      else await emit(c, 'return.flagged', lineId, { lineId, ref: line.ref, areas: body.flaggedAreas, partnerId: line.partner_id });
      await emit(c, 'return.recorded', lineId, { lineId, userId: line.user_id, ref: line.ref });
      await refreshBookingStatus(c, line.booking_id);
    }
    return { id: check.id, phase, lineStatus: phase === 'handover' ? 'active' : 'completed', flaggedAreas: check.flagged_areas };
  });
}

/** Shop raises a damage claim against the deposit after a return. */
export async function fileClaim(lineId, { amountPaise, description, evidenceIds }, scope, actor) {
  return tx(async (c) => {
    const line = await bikeLine(c, lineId, scope);
    const ret = await q1(c, `select 1 as x from handover_checks where booking_line_id=$1 and phase='return'`, [lineId]);
    if (!ret) throw conflict('RETURN_NOT_RECORDED', 'Record the return before filing a claim');
    const dep = await q1(c, 'select * from deposits where booking_line_id=$1', [lineId]);
    if (!dep) throw conflict('NO_DEPOSIT', 'There is no deposit to claim against');
    if (amountPaise > dep.amount_paise) throw unprocessable('CLAIM_ABOVE_DEPOSIT', `A claim cannot exceed the deposit of ${dep.amount_paise} paise`);
    await requireOwned(c, actor.userId, evidenceIds);

    const claim = await q1(c, `insert into damage_claims (booking_line_id, partner_id, amount_paise, description, evidence_ids) values ($1,$2,$3,$4,$5) returning id, status`, [lineId, line.partner_id, amountPaise, description, evidenceIds]);
    await c.query(`update deposits set release_after = null where booking_line_id=$1`, [lineId]); // hold stays until ops decide
    await emit(c, 'claim.opened', claim.id, { claimId: claim.id, lineId, userId: line.user_id, ref: line.ref });
    return claim;
  });
}

// ───────────────────────── guest side ─────────────────────────

/** The guest confirms or disputes what the shop recorded. A dispute opens a support ticket. */
export async function touristDecision(userId, bookingId, phase, { lineId, decision, note }) {
  return tx(async (c) => {
    const line = await q1(
      c,
      `select bl.id, b.ref, b.id as booking_id from booking_lines bl join bookings b on b.id = bl.booking_id
        where b.user_id=$1 and (b.id::text=$2 or b.ref=$2) and bl.kind='bike' and ($3::uuid is null or bl.id=$3) and bl.status in ('active','completed') limit 1`,
      [userId, bookingId, lineId ?? null],
    );
    if (!line) throw notFound('Bike booking');
    const check = await q1(c, `select * from handover_checks where booking_line_id=$1 and phase=$2 for update`, [line.id, phase]);
    if (!check) throw conflict('CONDITION_NOT_RECORDED', 'The shop has not recorded the bike condition yet');
    if (check.tourist_decision) throw conflict('ALREADY_DECIDED', 'You already answered for this check');
    if (decision === 'disputed' && !note) throw unprocessable('NOTE_REQUIRED', 'Describe what looks different', { field: 'note' });

    await c.query(`update handover_checks set tourist_decision=$2, tourist_note=$3, decided_at=now() where id=$1`, [check.id, decision, note ?? null]);
    let ticketId = null;
    if (decision === 'disputed') {
      const t = await q1(c, `insert into tickets (user_id, booking_id, category, subject) values ($1,$2,'damage',$3) returning id`, [userId, line.booking_id, `Bike ${phase} condition disputed (${line.ref})`]);
      await c.query(`insert into ticket_messages (ticket_id, author_user_id, author_kind, body) values ($1,$2,'tourist',$3)`, [t.id, userId, note]);
      ticketId = t.id;
      await emit(c, 'handover.disputed', line.id, { lineId: line.id, ref: line.ref, phase, ticketId });
    }
    return { lineId: line.id, phase, decision, ticketId };
  });
}

// ───────────────────────── ops side ─────────────────────────

export function listClaims({ status }) {
  return q(
    pool,
    `select dc.*, b.ref, p.business_name,
            (select jsonb_build_object('photoIds', photo_ids, 'flaggedAreas', flagged_areas, 'note', note) from handover_checks h where h.booking_line_id = dc.booking_line_id and h.phase='handover') as handover,
            (select jsonb_build_object('photoIds', photo_ids, 'flaggedAreas', flagged_areas, 'note', note, 'touristDecision', tourist_decision, 'touristNote', tourist_note) from handover_checks h where h.booking_line_id = dc.booking_line_id and h.phase='return') as "return",
            d.amount_paise as deposit_paise, d.status as deposit_status
       from damage_claims dc join booking_lines bl on bl.id = dc.booking_line_id join bookings b on b.id = bl.booking_id join partners p on p.id = dc.partner_id
       left join deposits d on d.booking_line_id = dc.booking_line_id
      where ($1::text is null or dc.status = $1) order by dc.created_at desc limit 100`,
    [status ?? null],
  );
}

/** Ops decides a claim. Upheld captures the amount from the deposit hold and releases the rest. */
export async function decideClaim(claimId, { decision, amountPaise, note }, actorId) {
  return tx(async (c) => {
    const claim = await q1(c, `select * from damage_claims where id=$1 and status='open' for update`, [claimId]);
    if (!claim) throw notFound('Open claim');
    const dep = await q1(c, 'select * from deposits where booking_line_id=$1 for update', [claim.booking_line_id]);
    const line = await q1(c, `select bl.booking_id, o.partner_id from booking_lines bl join outlets o on o.id = bl.outlet_id where bl.id=$1`, [claim.booking_line_id]);

    let captured = 0;
    if (decision === 'upheld') {
      captured = Math.min(amountPaise ?? claim.amount_paise, claim.amount_paise, dep.amount_paise);
      await gateway.captureDeposit({ ref: dep.provider_ref, amountPaise: captured });
      await post(c, {
        bookingId: line.booking_id,
        lineId: claim.booking_line_id,
        memo: 'Damage claim captured from deposit',
        entries: [
          { account: account.gateway, direction: 'debit', amount: captured },
          { account: account.partner(line.partner_id), direction: 'credit', amount: captured },
        ],
      });
    } else {
      await gateway.releaseDeposit({ ref: dep.provider_ref });
    }
    await c.query(`update deposits set status = $2, captured_paise = $3, released_at = now() where id=$1`, [dep.id, decision === 'upheld' ? 'captured' : 'released', captured]);
    await c.query(`update damage_claims set status=$2, decided_by=$3, decision_note=$4, decided_amount=$5, decided_at=now() where id=$1`, [claimId, decision, actorId, note ?? null, captured]);
    await emit(c, 'claim.decided', claimId, { claimId, decision, capturedPaise: captured });
    return { claimId, decision, capturedPaise: captured };
  });
}

/** Worker task: release deposits whose fine window passed and that have no open claim. */
export async function releaseDueDeposits(limit = 50) {
  const rows = await q(
    pool,
    `select d.id, d.provider_ref from deposits d
      where d.status='authorised' and d.release_after <= now()
        and not exists (select 1 from damage_claims c where c.booking_line_id = d.booking_line_id and c.status='open')
      order by d.release_after limit $1`,
    [limit],
  );
  let n = 0;
  for (const d of rows) {
    try {
      await gateway.releaseDeposit({ ref: d.provider_ref });
      await pool.query(`update deposits set status='released', released_at=now() where id=$1 and status='authorised'`, [d.id]);
      n += 1;
    } catch (err) {
      // provider not ready: leave it authorised, the next run retries
      logger.warn({ err, depositId: d.id }, 'deposit release failed, will retry');
    }
  }
  return n;
}
