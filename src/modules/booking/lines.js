import { q1 } from '../../core/db.js';
import { notFound } from '../../core/errors.js';

/** Loads one booking line of a given kind, only if it sits in an outlet the caller may see. Locks the row. */
export async function loadScopedLine(db, lineId, kind, scope) {
  const sc = scope.at(3);
  const line = await q1(
    db,
    `select bl.*, b.user_id, b.ref, b.lead_traveller, b.status as booking_status, b.vehicle_number, o.partner_id, o.check_in_time
       from booking_lines bl join bookings b on b.id = bl.booking_id join outlets o on o.id = bl.outlet_id
      where bl.id = $1 and bl.kind = $2 and ${sc.sql}
      for update of bl`,
    [lineId, kind, ...sc.params],
  );
  if (!line) throw notFound('Booking');
  return line;
}
