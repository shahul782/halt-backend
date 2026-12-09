import { pool, q, tx } from '../../core/db.js';
import { emit } from '../../core/outbox.js';

/**
 * Telematics intake. Pings arrive in batches. A ping that moves a bike from inside to
 * outside the Puducherry geofence raises one `fleet.violation` event, not one per ping.
 */
export async function recordPings(pings) {
  return tx(async (c) => {
    let violations = 0;
    for (const p of pings) {
      const prev = (await q(c, 'select geofence_state from fleet_pings where unit_id=$1 order by recorded_at desc limit 1', [p.unitId]))[0];
      await c.query(
        `insert into fleet_pings (unit_id, lat, lng, geofence_state, immobilised, recorded_at) values ($1,$2,$3,$4,$5,coalesce($6::timestamptz, now()))`,
        [p.unitId, p.lat, p.lng, p.geofence, p.immobilised ?? false, p.recordedAt ?? null],
      );
      if (p.geofence === 'outside' && prev?.geofence_state !== 'outside') {
        violations += 1;
        await emit(c, 'fleet.violation', p.unitId, { unitId: p.unitId, lat: p.lat, lng: p.lng });
      }
    }
    return { accepted: pings.length, violations };
  });
}

/** Bikes whose latest ping is outside the geofence and that are still on rent. */
export const violations = () =>
  q(
    pool,
    `select u.id as unit_id, u.label as plate, l.name as model, b.ref, p.business_name, fp.lat, fp.lng, fp.recorded_at, fp.immobilised
       from booking_lines bl
       join units u on u.id = bl.unit_id
       join listings l on l.id = bl.listing_id
       join bookings b on b.id = bl.booking_id
       join outlets o on o.id = bl.outlet_id
       join partners p on p.id = o.partner_id
       join lateral (select * from fleet_pings where unit_id = u.id order by recorded_at desc limit 1) fp on true
      where bl.kind = 'bike' and bl.status = 'active' and fp.geofence_state = 'outside'
      order by fp.recorded_at desc`,
  );
