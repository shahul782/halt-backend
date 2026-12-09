import { pool, q, q1, tx } from '../../core/db.js';
import { conflict, notFound } from '../../core/errors.js';
import { emit } from '../../core/outbox.js';
import { decodeKeyset, keysetPage, keysetWhere } from '../../core/pagination.js';

// ───────────────────────── tickets ─────────────────────────

export async function createTicket(userId, { bookingId, category, subject, body }) {
  return tx(async (c) => {
    if (bookingId) {
      const own = await q1(c, 'select 1 as x from bookings where id=$1 and user_id=$2', [bookingId, userId]);
      if (!own) throw notFound('Booking');
    }
    const t = await q1(c, `insert into tickets (user_id, booking_id, category, subject) values ($1,$2,$3,$4) returning *`, [userId, bookingId ?? null, category, subject]);
    await c.query(`insert into ticket_messages (ticket_id, author_user_id, author_kind, body) values ($1,$2,'tourist',$3)`, [t.id, userId, body]);
    await emit(c, 'ticket.opened', t.id, { ticketId: t.id, category });
    return t;
  });
}

export async function listTickets(userId, { cursor, limit }) {
  const { t, i } = decodeKeyset(cursor);
  const rows = await q(pool, `select tk.* from tickets tk where tk.user_id=$1 and ${keysetWhere('tk', 2, 3)} order by tk.created_at desc, tk.id desc limit $4`, [userId, t, i, limit + 1]);
  return keysetPage(rows, limit);
}

export async function getTicket(ticketId, { userId } = {}) {
  const ticket = await q1(pool, `select * from tickets where id=$1 and ($2::uuid is null or user_id=$2)`, [ticketId, userId ?? null]);
  if (!ticket) throw notFound('Ticket');
  const messages = await q(pool, `select id, author_kind, body, created_at from ticket_messages where ticket_id=$1 order by created_at`, [ticketId]);
  return { ...ticket, messages };
}

/** The guest or an ops agent adds a message. An agent reply marks the ticket answered. */
export async function addMessage(ticketId, { userId, kind, body }) {
  return tx(async (c) => {
    const t = await q1(c, `select * from tickets where id=$1 and ($2::text <> 'tourist' or user_id=$3) for update`, [ticketId, kind, userId]);
    if (!t) throw notFound('Ticket');
    if (t.status === 'closed') throw conflict('TICKET_CLOSED', 'This ticket is closed. Open a new one');
    const m = await q1(c, `insert into ticket_messages (ticket_id, author_user_id, author_kind, body) values ($1,$2,$3,$4) returning id, author_kind, body, created_at`, [ticketId, userId, kind, body]);
    await c.query(`update tickets set status = $2, updated_at = now() where id=$1`, [ticketId, kind === 'ops' ? 'answered' : 'open']);
    if (kind === 'ops') await emit(c, 'ticket.answered', ticketId, { ticketId, userId: t.user_id });
    return m;
  });
}

// ───────────────────────── reviews ─────────────────────────

/** One review per completed service. The guest rates stay, bike and parking separately. */
export async function createReview(userId, bookingId, { lineId, rating, tags, body }) {
  const line = await q1(
    pool,
    `select bl.id, bl.outlet_id from booking_lines bl join bookings b on b.id = bl.booking_id
      where bl.id=$1 and b.user_id=$2 and (b.id::text=$3 or b.ref=$3) and bl.status='completed'`,
    [lineId, userId, bookingId],
  );
  if (!line) throw conflict('NOT_REVIEWABLE', 'You can review a service after it is completed');
  return q1(pool, `insert into reviews (booking_line_id, user_id, outlet_id, rating, tags, body) values ($1,$2,$3,$4,$5,$6) returning id, rating, tags, body, created_at`, [line.id, userId, line.outlet_id, rating, tags ?? [], body ?? null]);
}

export function listOutletReviews(scope, { cursor, limit }) {
  const { t, i } = decodeKeyset(cursor);
  const sc = scope.at(4);
  return q(
    pool,
    `select r.id, r.rating, r.tags, r.body, r.reply, r.replied_at, r.created_at, o.name as outlet_name
       from reviews r join outlets o on o.id = r.outlet_id
      where ${keysetWhere('r', 1, 2)} and ${sc.sql}
      order by r.created_at desc, r.id desc limit $3`,
    [t, i, limit + 1, ...sc.params],
  ).then((rows) => keysetPage(rows, limit));
}

export async function replyToReview(reviewId, reply, scope) {
  const sc = scope.at(3);
  const row = await q1(
    pool,
    `update reviews r set reply=$1, replied_at=now() where r.id=$2 and r.reply is null and ${sc.sql} returning r.id, r.reply, r.replied_at`,
    [reply, reviewId, ...sc.params],
  );
  if (!row) throw conflict('CANNOT_REPLY', 'The review was not found or already has a reply');
  return row;
}
