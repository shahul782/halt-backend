import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../core/auth.js';
import { notFound } from '../core/errors.js';
import { idempotent } from '../core/idempotency.js';
import { searchLimiter } from '../core/rate-limit.js';
import { date, idParam, pageQuery, phone, plate, uuid, withDateRange } from '../core/schemas.js';
import { validate } from '../core/validate.js';
import { authRoutes } from './auth.js';
import * as search from '../modules/search/service.js';
import * as cart from '../modules/cart/service.js';
import * as booking from '../modules/booking/service.js';
import * as handover from '../modules/handover/service.js';
import * as docs from '../modules/documents/service.js';
import * as support from '../modules/support/service.js';
import * as profile from '../modules/profile/service.js';

const router = Router();
router.use(authRoutes('tourist'));

const needAuth = authenticate('tourist');

// ───────────────────────── search and detail ─────────────────────────
const csv = z.string().optional().transform((s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined));
const searchQuery = withDateRange({
  startDate: date,
  endDate: date,
  qty: z.coerce.number().int().min(1).max(10).default(1),
  adults: z.coerce.number().int().min(1).max(20).optional(),
  area: z.string().trim().max(60).optional(),
  maxRatePaise: z.coerce.number().int().positive().optional(),
  amenities: csv,
  vehicleType: z.enum(['car', 'bike', 'suv']).optional(),
  sort: z.enum(['recommended', 'price_asc', 'price_desc', 'rating']).default('recommended'),
}).and(pageQuery);

const detailQuery = z.object({ startDate: date.optional(), endDate: date.optional(), qty: z.coerce.number().int().min(1).max(10).default(1) });

for (const [path, kind] of [['/stays', 'room'], ['/bikes', 'bike'], ['/parking', 'parking']]) {
  router.get(path, searchLimiter, validate({ query: searchQuery }), async (req, res) => {
    res.json(await search.search(kind, req.valid.query));
  });
  router.get(`${path}/:id`, searchLimiter, validate({ params: idParam, query: detailQuery }), async (req, res) => {
    res.json(await search.detail(kind, req.valid.params.id, req.valid.query));
  });
}

// ───────────────────────── everything below needs a signed-in tourist ─────────────────────────
router.use(needAuth);

const lineInput = withDateRange({ listingId: uuid, startDate: date, endDate: date, qty: z.coerce.number().int().min(1).max(10).default(1) });

router.post('/quotes', validate({ body: z.object({ lines: z.array(lineInput).min(1).max(6) }) }), async (req, res) => {
  res.json(await cart.quoteOnly(req.valid.body.lines));
});

// Holds and the cart are one thing: a hold is a cart line with a timer.
const addToCart = async (req, res) => res.status(201).json(await cart.addLine(req.auth.userId, req.valid.body));
router.post('/holds', validate({ body: lineInput }), addToCart);
router.post('/cart/lines', validate({ body: lineInput }), addToCart);
router.get('/cart', async (req, res) => res.json(await cart.getCart(req.auth.userId)));
router.get('/cart/lines', async (req, res) => {
  const { lines } = await cart.getCart(req.auth.userId);
  res.json({ items: lines });
});
router.get('/cart/lines/:id', validate({ params: idParam }), async (req, res) => {
  const { lines } = await cart.getCart(req.auth.userId);
  const line = lines.find((l) => l.id === req.valid.params.id);
  if (!line) throw notFound('Cart line');
  res.json(line);
});
router.delete('/cart/lines/:id', validate({ params: idParam }), async (req, res) => res.json(await cart.removeLine(req.auth.userId, req.valid.params.id)));
router.delete('/cart', async (req, res) => res.json(await cart.clearCart(req.auth.userId)));

// ───────────────────────── documents ─────────────────────────
router.post(
  '/documents',
  validate({
    body: z.object({
      kind: z.enum(['id_proof', 'licence']),
      contentType: z.enum(['image/jpeg', 'image/png', 'application/pdf']),
      expiresOn: date.optional(),
    }),
  }),
  async (req, res) => res.status(201).json(await docs.createUpload({ userId: req.auth.userId, ...req.valid.body })),
);
router.get('/documents', async (req, res) => res.json({ items: await docs.listMine(req.auth.userId) }));

// ───────────────────────── checkout ─────────────────────────
const checkoutBody = z.object({
  adults: z.number().int().min(1).max(20).default(1),
  leadTraveller: z.object({
    fullName: z.string().trim().min(2).max(100),
    phone,
    nationality: z.string().trim().max(60).optional(),
  }),
  vehicleNumber: plate.optional(),
});

router.post('/bookings', idempotent(), validate({ body: checkoutBody }), async (req, res) => {
  res.status(201).json(await booking.createBooking(req.auth.userId, req.valid.body));
});

router.post(
  '/bookings/:id/pay',
  idempotent(),
  validate({ params: idParam, body: z.object({ method: z.enum(['upi', 'upi_app', 'card']), upiId: z.string().trim().regex(/^[\w.\-]{2,}@[a-zA-Z]{2,}$/, 'Enter a valid UPI ID').optional() }) }),
  async (req, res) => res.status(201).json(await booking.startPayment(req.auth.userId, req.valid.params.id, req.valid.body)),
);

// ───────────────────────── trips ─────────────────────────
const tripParam = z.object({ id: z.string().min(3).max(40) }); // uuid or reference like PB-0001

router.get('/trips', validate({ query: z.object({ tab: z.enum(['upcoming', 'active', 'past']).default('upcoming') }).and(pageQuery) }), async (req, res) => {
  res.json(await booking.listTrips(req.auth.userId, req.valid.query));
});
router.get('/trips/:id', validate({ params: tripParam }), async (req, res) => res.json(await booking.getTrip(req.auth.userId, req.valid.params.id)));
router.get('/bookings/:id', validate({ params: tripParam }), async (req, res) => res.json(await booking.getTrip(req.auth.userId, req.valid.params.id)));
router.get('/trips/:id/invoices', validate({ params: tripParam }), async (req, res) => res.json(await booking.receipts(req.auth.userId, req.valid.params.id)));

const decision = z.object({ lineId: uuid.optional(), decision: z.enum(['confirmed', 'disputed']), note: z.string().trim().max(1000).optional() });
router.post('/trips/:id/bike/handover', validate({ params: tripParam, body: decision }), async (req, res) => {
  res.json(await handover.touristDecision(req.auth.userId, req.valid.params.id, 'handover', req.valid.body));
});
router.post('/trips/:id/bike/return', validate({ params: tripParam, body: decision }), async (req, res) => {
  res.json(await handover.touristDecision(req.auth.userId, req.valid.params.id, 'return', req.valid.body));
});

router.post(
  '/trips/:id/extend',
  idempotent(),
  validate({
    params: idParam,
    body: z.object({ lines: z.array(z.object({ lineId: uuid, newEndDate: date })).min(1).max(3), preview: z.boolean().default(false) }),
  }),
  async (req, res) => res.status(req.valid.body.preview ? 200 : 201).json(await booking.extend(req.auth.userId, req.valid.params.id, req.valid.body)),
);

const cancelBody = z.object({ lineIds: z.array(uuid).min(1).max(3) });
router.post('/trips/:id/cancel-preview', validate({ params: idParam, body: cancelBody }), async (req, res) => {
  res.json(await booking.cancelPreview(req.auth.userId, req.valid.params.id, req.valid.body.lineIds));
});
router.post(
  '/trips/:id/cancel',
  idempotent(),
  validate({
    params: idParam,
    body: cancelBody.extend({
      reason: z.enum(['change_of_plans', 'found_better_option', 'weather', 'health', 'price', 'other']),
      note: z.string().trim().max(500).optional(),
    }),
  }),
  async (req, res) => res.json(await booking.cancel(req.auth.userId, req.valid.params.id, req.valid.body)),
);

router.post(
  '/trips/:id/reviews',
  validate({
    params: tripParam,
    body: z.object({ lineId: uuid, rating: z.number().int().min(1).max(5), tags: z.array(z.string().trim().max(30)).max(6).optional(), body: z.string().trim().max(2000).optional() }),
  }),
  async (req, res) => res.status(201).json(await support.createReview(req.auth.userId, req.valid.params.id, req.valid.body)),
);

// ───────────────────────── support ─────────────────────────
router.get('/tickets', validate({ query: pageQuery }), async (req, res) => res.json(await support.listTickets(req.auth.userId, req.valid.query)));
router.post(
  '/tickets',
  validate({
    body: z.object({
      bookingId: uuid.optional(),
      category: z.enum(['bike_breakdown', 'damage', 'stay', 'payment', 'other']),
      subject: z.string().trim().min(3).max(150),
      body: z.string().trim().min(3).max(3000),
    }),
  }),
  async (req, res) => res.status(201).json(await support.createTicket(req.auth.userId, req.valid.body)),
);
router.get('/tickets/:id', validate({ params: idParam }), async (req, res) => res.json(await support.getTicket(req.valid.params.id, { userId: req.auth.userId })));
router.post('/tickets/:id/messages', validate({ params: idParam, body: z.object({ body: z.string().trim().min(1).max(3000) }) }), async (req, res) => {
  res.status(201).json(await support.addMessage(req.valid.params.id, { userId: req.auth.userId, kind: 'tourist', body: req.valid.body.body }));
});

// ───────────────────────── profile ─────────────────────────
router.get('/me', async (req, res) => res.json(await profile.getMe(req.auth.userId)));
router.put(
  '/me',
  validate({
    body: z.object({
      fullName: z.string().trim().min(2).max(100).optional(),
      email: z.string().trim().toLowerCase().email().optional(),
      language: z.enum(['en', 'ta', 'hi', 'fr']).optional(),
      notify: z.object({ whatsapp: z.boolean(), sms: z.boolean(), push: z.boolean() }).partial().optional(),
    }),
  }),
  async (req, res) => res.json(await profile.updateMe(req.auth.userId, req.valid.body)),
);

const traveller = z.object({ fullName: z.string().trim().min(2).max(100), phone: phone.optional(), isPrimary: z.boolean().default(false) });
router.get('/me/travellers', async (req, res) => res.json({ items: await profile.listTravellers(req.auth.userId) }));
router.post('/me/travellers', validate({ body: traveller }), async (req, res) => res.status(201).json(await profile.saveTraveller(req.auth.userId, null, req.valid.body)));
router.put('/me/travellers/:id', validate({ params: idParam, body: traveller }), async (req, res) => res.json(await profile.saveTraveller(req.auth.userId, req.valid.params.id, req.valid.body)));
router.delete('/me/travellers/:id', validate({ params: idParam }), async (req, res) => {
  await profile.deleteTraveller(req.auth.userId, req.valid.params.id);
  res.status(204).end();
});

router.get('/me/vehicles', async (req, res) => res.json({ items: await profile.listVehicles(req.auth.userId) }));
router.post('/me/vehicles', validate({ body: z.object({ plate, label: z.string().trim().max(40).optional() }) }), async (req, res) => res.status(201).json(await profile.saveVehicle(req.auth.userId, req.valid.body)));
router.delete('/me/vehicles/:id', validate({ params: idParam }), async (req, res) => {
  await profile.deleteVehicle(req.auth.userId, req.valid.params.id);
  res.status(204).end();
});

router.post('/me/export', async (req, res) => res.json(await profile.exportData(req.auth.userId)));
router.delete('/me', async (req, res) => {
  await profile.deleteAccount(req.auth.userId);
  res.status(204).end();
});

export default router;