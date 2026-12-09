import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { verifySignature } from '../adapters/payments.js';
import { badRequest, notFound, unauthorized } from '../core/errors.js';
import { validate } from '../core/validate.js';
import { uuid } from '../core/schemas.js';
import * as payments from '../modules/payments/service.js';
import * as fleet from '../modules/fleet/service.js';

/**
 * Provider callbacks. They are not user routes: each is authenticated by a signature
 * over the raw body, and each is idempotent on the provider's event id.
 * app.js mounts express.json with a `verify` hook that keeps req.rawBody.
 */
const router = Router();

function signed(secret, header) {
  return (req, _res, next) => {
    if (!verifySignature(secret, req.rawBody, req.headers[header])) return next(unauthorized('BAD_SIGNATURE', 'Signature check failed'));
    return next();
  };
}

// Payment gateway events: captured, failed, refund processed.
router.post('/razorpay', signed(env.RAZORPAY_WEBHOOK_SECRET, 'x-razorpay-signature'), async (req, res) => {
  const eventId = req.headers['x-razorpay-event-id'];
  if (!eventId) throw badRequest('EVENT_ID_REQUIRED', 'Missing event id');
  const out = await payments.receiveWebhook('razorpay', String(eventId), req.body.event ?? 'unknown', req.body, payments.razorpayHandler(req.body));
  res.json({ ok: true, ...out });
});

// Bike tracker pings and geofence changes, in batches.
const ping = z.object({
  unitId: uuid,
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  geofence: z.enum(['inside', 'outside']),
  immobilised: z.boolean().optional(),
  recordedAt: z.string().datetime().optional(),
});
router.post('/telematics', signed(env.TELEMATICS_WEBHOOK_SECRET, 'x-signature'), validate({ body: z.object({ pings: z.array(ping).min(1).max(500) }) }), async (req, res) => {
  res.status(202).json(await fleet.recordPings(req.valid.body.pings));
});

// WhatsApp delivery receipts and replies. Stored for the support team; not acted on here.
router.post('/whatsapp', signed(env.WHATSAPP_WEBHOOK_SECRET, 'x-hub-signature-256'), async (req, res) => {
  const id = req.body?.entry?.[0]?.id ?? `wa-${Date.now()}`;
  await payments.receiveWebhook('whatsapp', String(id), 'message', req.body, async () => {});
  res.json({ ok: true });
});

// Development only: simulate the gateway capturing a payment for an order.
if (!env.isProd) {
  router.post('/dev/capture', validate({ body: z.object({ orderId: z.string().min(5).max(80) }) }), async (req, res) => {
    if (!payments.isDevGateway()) throw notFound('Route');
    const out = await payments.devCapture(req.valid.body.orderId);
    if (!out) throw notFound('Order');
    res.json({ ok: true, ...out });
  });
}

export default router;
