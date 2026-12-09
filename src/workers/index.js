import { closePool, pool, q, q1, tx } from '../core/db.js';
import { logger } from '../core/logger.js';
import { notifyUser } from '../adapters/notifier.js';
import { expireHolds } from '../modules/inventory/service.js';
import { expireUnpaid } from '../modules/booking/service.js';
import { processPendingRefunds } from '../modules/payments/service.js';
import { releaseDueDeposits } from '../modules/handover/service.js';

/**
 * Background jobs. Run as a separate process (`npm run worker`), one instance is enough;
 * every task is safe to run twice because it only acts on rows that are still due.
 */
const notifyUserId = async (userId, template, data) => {
  const user = await q1(pool, `select id, phone, notify from users where id=$1 and status='active'`, [userId]);
  if (user) await notifyUser(user, template, data);
};

const notifyPartner = async (partnerId, template, data) => {
  const people = await q(pool, `select u.id, u.phone, u.notify from partner_staff ps join users u on u.id=ps.user_id where ps.partner_id=$1 and ps.removed_at is null and ps.role in ('owner','manager')`, [partnerId]);
  await Promise.all(people.map((u) => notifyUser(u, template, data)));
};

/** topic -> what to do. Topics not listed here are for the ops panel and are only logged. */
const HANDLERS = {
  'booking.confirmed': (p) => notifyUserId(p.userId, 'booking_confirmed', p),
  'booking.cancelled': (p) => notifyUserId(p.userId, 'booking_cancelled', p),
  'booking.extended': (p) => notifyUserId(p.userId, 'booking_extended', p),
  'booking.failed': (p) => notifyUserId(p.userId, 'booking_failed', p),
  'handover.recorded': (p) => notifyUserId(p.userId, 'confirm_bike_condition', p),
  'return.recorded': (p) => notifyUserId(p.userId, 'return_recorded', p),
  'stay.completed': (p) => notifyUserId(p.userId, 'review_prompt', p),
  'ticket.answered': (p) => notifyUserId(p.userId, 'ticket_answered', p),
  'partner.booking.created': (p) => notifyPartner(p.partnerId, 'new_booking', p),
  'parking.overstay': (p) => notifyPartner(p.partnerId, 'parking_overstay', p),
  'return.flagged': (p) => notifyPartner(p.partnerId, 'return_flagged', p),
  'onboarding.approved': (p) => notifyUserId(p.ownerUserId, 'onboarding_approved', p),
  'onboarding.rejected': (p) => notifyUserId(p.ownerUserId, 'onboarding_rejected', p),
  'fleet.immobilise': async (p) => logger.warn(p, 'immobilise command (dev: no tracker API wired)'),
};

async function dispatchOutbox(limit = 50) {
  return tx(async (c) => {
    const rows = await q(c, `select * from outbox_events where published_at is null and not dead and next_try_at <= now() order by id limit $1 for update skip locked`, [limit]);
    for (const e of rows) {
      try {
        const handler = HANDLERS[e.topic];
        if (handler) await handler(e.payload);
        else logger.debug({ topic: e.topic }, 'outbox event for ops, no delivery');
        await c.query('update outbox_events set published_at = now() where id=$1', [e.id]);
      } catch (err) {
        const attempts = e.attempts + 1;
        (attempts >= 10 ? logger.error : logger.warn).call(logger, { err, eventId: e.id, topic: e.topic, attempts, dead: attempts >= 10 }, 'outbox event failed');
        await c.query(
          `update outbox_events set attempts=$2, last_error=$3, dead = $2 >= 10, next_try_at = now() + make_interval(mins => least(60, power(2, $2)::int)) where id=$1`,
          [e.id, attempts, String(err.message).slice(0, 300)],
        );
      }
    }
    return rows.length;
  });
}

const TASKS = [
  ['holds', () => expireHolds(pool), 10_000],
  ['unpaid bookings', () => expireUnpaid(pool), 30_000],
  ['outbox', () => dispatchOutbox(), 3_000],
  ['refunds', () => processPendingRefunds(), 15_000],
  ['deposits', () => releaseDueDeposits(), 60_000],
  ['idempotency cleanup', () => pool.query(`delete from idempotency_keys where created_at < now() - interval '48 hours'`).then((r) => r.rowCount), 3_600_000],
  ['otp cleanup', () => pool.query(`delete from otp_codes where created_at < now() - interval '1 day'`).then((r) => r.rowCount), 3_600_000],
];

const timers = TASKS.map(([name, run, every]) => {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const n = await run();
      if (n) logger.info({ task: name, handled: n }, 'worker task');
    } catch (err) {
      logger.error({ err, task: name }, 'worker task failed');
    } finally {
      busy = false;
    }
  };
  tick();
  return setInterval(tick, every);
});

async function stop() {
  timers.forEach(clearInterval);
  await closePool().catch((err) => logger.error({ err }, 'closing db pool failed'));
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
logger.info('worker started');
process.on('unhandledRejection', (err) => logger.error({ err }, 'worker unhandled rejection'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'worker uncaught exception');
  process.exit(1);
});
