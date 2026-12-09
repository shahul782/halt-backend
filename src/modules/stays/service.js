import { pool, q, tx } from '../../core/db.js';
import { conflict } from '../../core/errors.js';
import { emit } from '../../core/outbox.js';
import { todayIST } from '../../core/dates.js';
import { loadScopedLine } from '../booking/lines.js';
import { refreshBookingStatus } from '../booking/service.js';

export function checkIn(lineId, scope) {
  return tx(async (c) => {
    const line = await loadScopedLine(c, lineId, 'room', scope);
    if (line.status !== 'confirmed') throw conflict('LINE_NOT_CHECK_IN_READY', 'This booking is not waiting for check-in');
    if (line.start_date > todayIST()) throw conflict('TOO_EARLY', `Check-in opens on ${line.start_date}`);
    await c.query(`update booking_lines set status='active', checked_in_at=now() where id=$1`, [lineId]);
    await emit(c, 'stay.checked_in', lineId, { lineId, ref: line.ref, userId: line.user_id });
    return { lineId, status: 'active' };
  });
}

export function checkOut(lineId, scope) {
  return tx(async (c) => {
    const line = await loadScopedLine(c, lineId, 'room', scope);
    if (line.status !== 'active') throw conflict('LINE_NOT_CHECKED_IN', 'This guest is not checked in');
    await c.query(`update booking_lines set status='completed', checked_out_at=now() where id=$1`, [lineId]);
    await refreshBookingStatus(c, line.booking_id);
    // Prompts the guest to review and makes the line count in the next payout.
    await emit(c, 'stay.completed', lineId, { lineId, ref: line.ref, userId: line.user_id });
    return { lineId, status: 'completed' };
  });
}

/** Guest never arrived. The night is kept by the hotel and the remaining nights go back on sale. */
export function noShow(lineId, scope) {
  return tx(async (c) => {
    const line = await loadScopedLine(c, lineId, 'room', scope);
    if (line.status !== 'confirmed') throw conflict('LINE_NOT_NO_SHOW', 'Only a booking that is still waiting can be marked no-show');
    if (line.start_date >= todayIST()) throw conflict('TOO_EARLY', 'A guest can be marked no-show after the check-in day starts');
    await c.query(`update booking_lines set status='no_show' where id=$1`, [lineId]);
    await c.query(`update inventory_claims set status='released' where booking_line_id=$1 and status='confirmed'`, [lineId]);
    await refreshBookingStatus(c, line.booking_id);
    await emit(c, 'stay.no_show', lineId, { lineId, ref: line.ref, userId: line.user_id });
    return { lineId, status: 'no_show' };
  });
}

/** Guest record for the Form C filing. Only the outlet that hosts the guest can read it. */
export async function formC(lineId, scope) {
  const line = await loadScopedLine(pool, lineId, 'room', scope);
  const docs = await q(pool, `select id, kind, status from documents where owner_user_id=$1 and kind='id_proof' order by created_at desc limit 1`, [line.user_id]);
  return { ref: line.ref, leadTraveller: line.lead_traveller, arrival: line.start_date, departure: line.end_date, documents: docs };
}

/** Rooms arriving, in house and leaving for a date. */
export function frontDesk(scope, date) {
  const sc = scope.at(2);
  return q(
    pool,
    `select bl.id, bl.status, bl.start_date, bl.end_date, bl.qty, b.ref, b.lead_traveller, b.adults, l.name as room
       from booking_lines bl join bookings b on b.id = bl.booking_id join listings l on l.id = bl.listing_id
      where bl.kind='room' and bl.status in ('confirmed','active')
        and (bl.start_date = $1::date or bl.end_date = $1::date or (bl.start_date <= $1::date and bl.end_date > $1::date))
        and ${sc.sql}
      order by bl.start_date, b.ref`,
    [date, ...sc.params],
  );
}
