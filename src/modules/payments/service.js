import { env } from '../../config/env.js';
import { pool, q, q1, tx } from '../../core/db.js';
import { logger } from '../../core/logger.js';
import { emit } from '../../core/outbox.js';
import { gateway } from '../../adapters/payments.js';
import { onPaymentCaptured } from '../booking/service.js';

/**
 * Webhook intake. Every event is stored raw first, deduplicated on the provider's
 * event id, then processed inside one transaction. A retry of the same event is a no-op.
 */
export async function receiveWebhook(provider, eventId, eventType, payload, handler) {
  const stored = await q1(
    pool,
    `insert into webhook_events (provider, event_id, event_type, payload) values ($1,$2,$3,$4)
     on conflict (provider, event_id) do update set event_type = excluded.event_type
     returning id, processed_at`,
    [provider, eventId, eventType, JSON.stringify(payload)],
  );
  if (stored.processed_at) return { duplicate: true };

  try {
    await tx(async (c) => {
      await handler(c);
      await c.query('update webhook_events set processed_at = now(), error = null where id=$1', [stored.id]);
    });
  } catch (err) {
    logger.error({ err, provider, eventId, eventType }, 'webhook processing failed');
    await pool.query('update webhook_events set error=$2 where id=$1', [stored.id, String(err.message).slice(0, 500)]);
    throw err; // a 5xx makes the provider retry
  }
  return { duplicate: false };
}

/** Maps a Razorpay event onto our state. */
export function razorpayHandler(event) {
  const entity = event.payload?.payment?.entity ?? event.payload?.refund?.entity ?? {};
  return async (c) => {
    switch (event.event) {
      case 'payment.captured': {
        const pay = await q1(c, 'select * from payments where provider_order_id=$1 for update', [entity.order_id]);
        if (!pay || pay.status === 'captured') return;
        if (entity.amount !== pay.amount_paise) throw new Error(`Amount mismatch on ${pay.provider_order_id}: expected ${pay.amount_paise}, got ${entity.amount}`);
        await c.query(`update payments set status='captured', provider_payment_id=$2, method=coalesce($3, method), captured_at=now() where id=$1`, [pay.id, entity.id, entity.method ?? null]);
        await onPaymentCaptured(c, { ...pay, status: 'captured', provider_payment_id: entity.id });
        return;
      }
      case 'payment.failed': {
        const pay = await q1(c, `update payments set status='failed' where provider_order_id=$1 and status='created' returning booking_id`, [entity.order_id]);
        if (pay) await emit(c, 'payment.failed', pay.booking_id, { bookingId: pay.booking_id });
        return;
      }
      case 'refund.processed':
        await c.query(`update refunds set status='processed' where provider_ref=$1`, [entity.id]);
        return;
      default:
        logger.debug({ type: event.event }, 'webhook event ignored');
    }
  };
}

/** Local-only: pretend the gateway captured an order. Disabled with real keys and in production. */
export async function devCapture(orderId) {
  const pay = await q1(pool, 'select * from payments where provider_order_id=$1', [orderId]);
  if (!pay) return null;
  const event = { event: 'payment.captured', payload: { payment: { entity: { id: `pay_dev_${pay.id.slice(0, 8)}`, order_id: orderId, amount: pay.amount_paise, method: 'upi' } } } };
  return receiveWebhook('razorpay', `dev-${orderId}`, event.event, event, razorpayHandler(event));
}

// ───────────────────────── refunds ─────────────────────────

/** Sends one pending refund to the gateway. Safe to call again; it only acts on `pending`. */
export async function processRefund(refundId) {
  return tx(async (c) => {
    const r = await q1(c, `select * from refunds where id=$1 and status='pending' for update skip locked`, [refundId]);
    if (!r) return null;
    const pay = await q1(c, `select * from payments where booking_id=$1 and purpose='booking' and status='captured' order by captured_at desc limit 1`, [r.booking_id]);
    if (!pay) throw new Error(`No captured payment to refund for booking ${r.booking_id}`);
    const out = await gateway.refund({ providerPaymentId: pay.provider_payment_id, amountPaise: r.amount_paise, receipt: r.id });
    await c.query(`update refunds set provider_ref=$2, status=$3 where id=$1`, [r.id, out.refundId, gateway.name === 'dev' ? 'processed' : 'pending']);
    return out;
  });
}

/** Worker task: retry refunds that did not reach the gateway. */
export async function processPendingRefunds(limit = 20) {
  const rows = await q(pool, `select id from refunds where status='pending' and provider_ref is null order by created_at limit $1`, [limit]);
  let done = 0;
  for (const r of rows) {
    try {
      if (await processRefund(r.id)) done += 1;
    } catch (err) {
      logger.warn({ err, refundId: r.id }, 'refund attempt failed, will retry');
    }
  }
  return done;
}

export const isDevGateway = () => gateway.name === 'dev' && !env.isProd;
