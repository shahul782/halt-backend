import { pool, q, q1, tx } from '../../core/db.js';
import { conflict, notFound } from '../../core/errors.js';
import { todayIST } from '../../core/dates.js';

const publicUser = (u) => ({ id: u.id, kind: u.kind, fullName: u.full_name, phone: u.phone, email: u.email, language: u.language, notify: u.notify, role: u.role });

export async function getMe(userId) {
  const u = await q1(pool, 'select * from users where id=$1', [userId]);
  if (!u) throw notFound('User');
  const docs = await q(pool, `select kind, status, expires_on from documents where owner_user_id=$1 and kind in ('id_proof','licence') order by created_at desc`, [userId]);
  return { ...publicUser(u), documents: docs };
}

export async function updateMe(userId, patch) {
  const u = await q1(
    pool,
    `update users set full_name = coalesce($2, full_name), email = coalesce($3, email), language = coalesce($4, language),
                      notify = coalesce(notify || $5::jsonb, notify), updated_at = now()
      where id=$1 returning *`,
    [userId, patch.fullName ?? null, patch.email ?? null, patch.language ?? null, patch.notify ? JSON.stringify(patch.notify) : null],
  );
  return publicUser(u);
}

// ── saved travellers ──
export const listTravellers = (userId) => q(pool, 'select id, full_name, phone, is_primary from saved_travellers where user_id=$1 order by is_primary desc, created_at', [userId]);

export async function saveTraveller(userId, id, { fullName, phone, isPrimary }) {
  return tx(async (c) => {
    if (isPrimary) await c.query('update saved_travellers set is_primary=false where user_id=$1', [userId]);
    const row = id
      ? await q1(c, 'update saved_travellers set full_name=$3, phone=$4, is_primary=$5 where id=$1 and user_id=$2 returning *', [id, userId, fullName, phone ?? null, Boolean(isPrimary)])
      : await q1(c, 'insert into saved_travellers (user_id, full_name, phone, is_primary) values ($1,$2,$3,$4) returning *', [userId, fullName, phone ?? null, Boolean(isPrimary)]);
    if (!row) throw notFound('Traveller');
    return row;
  });
}

export async function deleteTraveller(userId, id) {
  const r = await pool.query('delete from saved_travellers where id=$1 and user_id=$2', [id, userId]);
  if (r.rowCount === 0) throw notFound('Traveller');
}

// ── saved vehicles ──
export const listVehicles = (userId) => q(pool, 'select id, plate, label from saved_vehicles where user_id=$1 order by created_at', [userId]);

export async function saveVehicle(userId, { plate, label }) {
  return q1(pool, `insert into saved_vehicles (user_id, plate, label) values ($1,$2,$3) on conflict (user_id, plate) do update set label = excluded.label returning id, plate, label`, [userId, plate, label ?? null]);
}

export async function deleteVehicle(userId, id) {
  const r = await pool.query('delete from saved_vehicles where id=$1 and user_id=$2', [id, userId]);
  if (r.rowCount === 0) throw notFound('Vehicle');
}

/** Everything we hold about the user, as one JSON document (DPDP access request). */
export async function exportData(userId) {
  const [user, travellers, vehicles, documents, bookings, tickets, reviews] = await Promise.all([
    q1(pool, 'select id, kind, phone, email, full_name, language, notify, created_at from users where id=$1', [userId]),
    q(pool, 'select full_name, phone, is_primary from saved_travellers where user_id=$1', [userId]),
    q(pool, 'select plate, label from saved_vehicles where user_id=$1', [userId]),
    q(pool, 'select kind, status, expires_on, created_at from documents where owner_user_id=$1', [userId]),
    q(pool, 'select ref, status, start_date, end_date, total_paise, lead_traveller, created_at from bookings where user_id=$1 order by created_at', [userId]),
    q(pool, 'select category, subject, status, created_at from tickets where user_id=$1', [userId]),
    q(pool, 'select rating, tags, body, created_at from reviews where user_id=$1', [userId]),
  ]);
  return { generatedAt: new Date().toISOString(), user, travellers, vehicles, documents, bookings, tickets, reviews };
}

/**
 * Deletes the account. Refused while a trip is still ahead or running.
 * Booking and payment records stay (tax law), but the personal fields are scrubbed.
 */
export async function deleteAccount(userId) {
  await tx(async (c) => {
    const live = await q1(
      c,
      `select 1 as x from bookings where user_id=$1 and (status = 'pending_payment' or (status in ('confirmed','partially_cancelled') and end_date >= $2::date))
       union all select 1 from booking_lines bl join bookings b on b.id = bl.booking_id where b.user_id=$1 and bl.status='active' limit 1`,
      [userId, todayIST()],
    );
    if (live) throw conflict('ACTIVE_TRIP', 'Finish or cancel your current trips before deleting your account');

    await c.query(`update bookings set lead_traveller = '{"fullName":"deleted"}'::jsonb, vehicle_number = null where user_id=$1`, [userId]);
    await c.query('delete from saved_travellers where user_id=$1', [userId]);
    await c.query('delete from saved_vehicles where user_id=$1', [userId]);
    await c.query(`insert into outbox_events (topic, aggregate_id, payload) select 'document.purge', id::text, jsonb_build_object('key', storage_key) from documents where owner_user_id=$1`, [userId]);
    await c.query('delete from documents where owner_user_id=$1', [userId]);
    await c.query('update refresh_tokens set revoked_at = now() where user_id=$1 and revoked_at is null', [userId]);
    await c.query(`update users set status='deleted', full_name=null, email=null, phone='deleted:' || id::text, updated_at=now() where id=$1`, [userId]);
  });
}
