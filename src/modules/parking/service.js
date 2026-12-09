import { env } from '../../config/env.js';
import { pool, q, q1, tx } from '../../core/db.js';
import { conflict, notFound, unprocessable } from '../../core/errors.js';
import { emit } from '../../core/outbox.js';
import { readPassToken } from '../../core/tokens.js';
import { todayIST } from '../../core/dates.js';
import { loadScopedLine } from '../booking/lines.js';
import { refreshBookingStatus } from '../booking/service.js';

/**
 * One scan endpoint for the gate: the first scan opens a session, the next closes it.
 * Staying past the exit time (ends_on at PARKING_EXIT_HOUR_IST) is charged by the hour.
 */
export async function scan(token, scope) {
  const lineId = readPassToken(env.PASS_SECRET, token);
  if (!lineId) throw unprocessable('PASS_INVALID', 'This pass is not valid');

  return tx(async (c) => {
    const line = await loadScopedLine(c, lineId, 'parking', scope);
    const open = await q1(c, 'select * from parking_sessions where booking_line_id=$1 and exited_at is null for update', [lineId]);

    if (!open) {
      if (!['confirmed', 'active'].includes(line.status)) throw conflict('PASS_NOT_ACTIVE', 'This booking is not active');
      const today = todayIST();
      if (today < line.start_date || today > line.end_date) throw conflict('OUTSIDE_BOOKED_DATES', `This pass is valid from ${line.start_date} to ${line.end_date}`);
      const s = await q1(c, 'insert into parking_sessions (booking_line_id) values ($1) returning *', [lineId]);
      await c.query(`update booking_lines set status='active', checked_in_at=coalesce(checked_in_at, now()) where id=$1`, [lineId]);
      return { action: 'entry', sessionId: s.id, ref: line.ref, vehicleNumber: line.vehicle_number, validUntil: line.end_date };
    }

    const listing = await q1(c, 'select base_rate_paise from listings where id=$1', [line.listing_id]);
    const late = await q1(
      c,
      `select greatest(0, ceil(extract(epoch from now() - (((($1::date)::timestamp + make_interval(hours => $2)) at time zone 'Asia/Kolkata')) ) / 60))::int as minutes`,
      [line.end_date, env.PARKING_EXIT_HOUR_IST],
    );
    const hourly = Math.ceil(listing.base_rate_paise / 24);
    const overstayPaise = Math.ceil(late.minutes / 60) * hourly * line.qty;

    await c.query('update parking_sessions set exited_at=now(), overstay_minutes=$2, overstay_paise=$3 where id=$1', [open.id, late.minutes, overstayPaise]);
    await c.query(`update booking_lines set status='completed', checked_out_at=now() where id=$1`, [lineId]);
    await refreshBookingStatus(c, line.booking_id);
    if (overstayPaise > 0) await emit(c, 'parking.overstay', open.id, { sessionId: open.id, ref: line.ref, minutes: late.minutes, amountPaise: overstayPaise, partnerId: line.partner_id });
    return { action: 'exit', sessionId: open.id, ref: line.ref, overstayMinutes: late.minutes, overstayPaise };
  });
}

/** Lot owner sets or waives the overstay amount before it is collected. */
export async function settleOverstay(sessionId, amountPaise, scope) {
  const sc = scope.at(2);
  const row = await q1(
    pool,
    `update parking_sessions ps set overstay_paise = $1
      from booking_lines bl
     where ps.id = $2 and bl.id = ps.booking_line_id and ps.exited_at is not null and ${sc.sql}
     returning ps.id, ps.overstay_minutes, ps.overstay_paise`,
    [amountPaise, sessionId, ...sc.params],
  );
  if (!row) throw notFound('Parking session');
  return row;
}

/** Live count in the lot, today's bookings and what is still free, per zone. */
export function occupancy(scope) {
  const sc = scope.at(2);
  return q(
    pool,
    `select l.id as listing_id, l.name, l.capacity, o.id as outlet_id, o.name as outlet_name,
            (select count(*)::int from parking_sessions ps join booking_lines bl on bl.id = ps.booking_line_id
              where bl.listing_id = l.id and ps.exited_at is null) as in_lot,
            (select coalesce(sum(c.qty),0)::int from inventory_claims c
              where c.listing_id = l.id and c.status = 'confirmed' and c.during @> $1::date) as booked_today
       from listings l join outlets o on o.id = l.outlet_id
      where l.kind='parking' and l.active and ${sc.sql}
      order by o.name, l.name`,
    [todayIST(), ...sc.params],
  ).then((rows) => rows.map((r) => ({ ...r, free_now: Math.max(0, r.capacity - r.booked_today) })));
}

