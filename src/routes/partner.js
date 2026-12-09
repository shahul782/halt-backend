import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../core/auth.js';
import { date, email, geo, idParam, lineParam, pageQuery, paise, phone, uuid, withDateRange } from '../core/schemas.js';
import { assertOutlet, outletScope, partnerContext, requireApproved, requirePartner, requirePartnerRole } from '../core/tenancy.js';
import { validate } from '../core/validate.js';
import { todayIST } from '../core/dates.js';
import { authRoutes } from './auth.js';
import * as partner from '../modules/partner/service.js';
import * as docs from '../modules/documents/service.js';
import * as stays from '../modules/stays/service.js';
import * as handover from '../modules/handover/service.js';
import * as parking from '../modules/parking/service.js';
import * as support from '../modules/support/service.js';
import * as profile from '../modules/profile/service.js';

const router = Router();
router.use(authRoutes('partner'));
router.use(authenticate('partner'), partnerContext);

const manager = requirePartnerRole('owner', 'manager');
const owner = requirePartnerRole('owner');

// ───────────────────────── onboarding ─────────────────────────
const bank = z.object({ holderName: z.string().trim().min(2).max(100), ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/), last4: z.string().regex(/^\d{4}$/), providerRef: z.string().max(100).optional() });
const gstin = z.string().trim().toUpperCase().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Enter a valid GSTIN');
const pan = z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'Enter a valid PAN');

router.post(
  '/onboarding',
  validate({ body: z.object({ kind: z.enum(['hotel', 'bike_shop', 'parking']), businessName: z.string().trim().min(2).max(120), gstin: gstin.optional(), pan: pan.optional(), bank: bank.optional() }) }),
  async (req, res) => res.status(201).json(await partner.startOnboarding(req.auth.userId, req.valid.body)),
);

router.use(requirePartner);

router.put(
  '/onboarding',
  owner,
  validate({ body: z.object({ businessName: z.string().trim().min(2).max(120).optional(), gstin: gstin.optional(), pan: pan.optional(), bank: bank.optional() }) }),
  async (req, res) => res.json(await partner.updateOnboarding(req.partner, req.valid.body)),
);
router.get('/onboarding/status', async (req, res) => res.json(await partner.onboardingStatus(req.partner.id)));
router.post('/onboarding/documents', owner, validate({ body: z.object({ kind: z.enum(['kyc_pan', 'kyc_gst', 'kyc_bank', 'outlet_photo']), contentType: z.enum(['image/jpeg', 'image/png', 'application/pdf']) }) }), async (req, res) => {
  res.status(201).json(await docs.createUpload({ userId: req.auth.userId, partnerId: req.partner.id, ...req.valid.body }));
});
router.post('/onboarding/submit', owner, async (req, res) => res.json(await partner.submitOnboarding(req.partner)));

// Photos used as evidence at handover and return, and in claims.
router.post('/documents', validate({ body: z.object({ kind: z.enum(['condition_photo', 'claim_evidence', 'outlet_photo']), contentType: z.enum(['image/jpeg', 'image/png']) }) }), async (req, res) => {
  res.status(201).json(await docs.createUpload({ userId: req.auth.userId, partnerId: req.partner.id, ...req.valid.body }));
});

router.get('/me', async (req, res) => res.json({ ...(await profile.getMe(req.auth.userId)), business: { id: req.partner.id, kind: req.partner.kind, status: req.partner.status, role: req.partner.role } }));
router.put('/notification-settings', validate({ body: z.object({ whatsapp: z.boolean(), sms: z.boolean(), push: z.boolean() }).partial() }), async (req, res) => {
  res.json(await profile.updateMe(req.auth.userId, { notify: req.valid.body }));
});

// ───────────────────────── outlets ─────────────────────────
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const outletBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(2000).optional(),
  address: z.string().trim().min(5).max(300),
  area: z.string().trim().min(2).max(60),
  phone: phone.optional(),
  checkInTime: time.optional(),
  checkOutTime: time.optional(),
  rules: z.record(z.any()).optional(),
}).merge(geo.partial());

router.get('/outlets', async (req, res) => res.json({ items: await partner.listOutlets(req) }));
router.post('/outlets', manager, validate({ body: outletBody }), async (req, res) => res.status(201).json(await partner.createOutlet(req.partner, req.valid.body)));
router.get('/outlets/:id', validate({ params: idParam }), async (req, res) => {
  await assertOutlet(req, req.valid.params.id);
  res.json({ listings: await partner.listListings(req.valid.params.id) });
});
router.put('/outlets/:id', manager, validate({ params: idParam, body: outletBody.partial().extend({ status: z.enum(['active', 'paused']).optional() }) }), async (req, res) => {
  await assertOutlet(req, req.valid.params.id);
  res.json(await partner.updateOutlet(req, req.valid.params.id, req.valid.body));
});

// ───────────────────────── listings: rooms, bike models, parking zones ─────────────────────────
const listingBody = z.object({
  kind: z.enum(['room', 'bike', 'parking']),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(2000).optional(),
  attrs: z.record(z.any()).optional(),
  baseRatePaise: paise,
  capacity: z.number().int().min(1).max(5000).optional(),
  maxAdults: z.number().int().min(1).max(10).optional(),
  depositPaise: paise.optional(),
  cancelPolicy: z.object({ freeHoursBefore: z.number().int().min(0).max(720), lateRefundBps: z.number().int().min(0).max(10000) }).partial().optional(),
});

router.post('/outlets/:id/listings', manager, validate({ params: idParam, body: listingBody }), async (req, res) => {
  const outlet = await assertOutlet(req, req.valid.params.id);
  res.status(201).json(await partner.createListing(req, outlet, req.valid.body));
});
router.put('/listings/:id', manager, validate({ params: idParam, body: listingBody.omit({ kind: true }).partial().extend({ active: z.boolean().optional() }) }), async (req, res) => {
  res.json(await partner.updateListing(req, req.valid.params.id, req.valid.body));
});

const rateRule = z
  .object({
    kind: z.enum(['weekday_uplift', 'date_uplift', 'min_stay']),
    weekdays: z.array(z.number().int().min(0).max(6)).min(1).optional(),
    startsOn: date.optional(),
    endsOn: date.optional(),
    upliftBps: z.number().int().min(-5000).max(20000).optional(),
    minDays: z.number().int().min(1).max(30).optional(),
  })
  .refine((r) => (r.kind === 'min_stay' ? r.minDays : r.upliftBps !== undefined), { message: 'This rule type is missing its value' })
  .refine((r) => r.kind !== 'weekday_uplift' || r.weekdays, { message: 'Pick the weekdays', path: ['weekdays'] })
  .refine((r) => r.kind !== 'date_uplift' || (r.startsOn && r.endsOn && r.endsOn >= r.startsOn), { message: 'Give a start and end date', path: ['startsOn'] });

router.get('/listings/:id/rates', validate({ params: idParam }), async (req, res) => {
  await partner.ownListing(req, req.valid.params.id);
  res.json({ items: await partner.getRates(req.valid.params.id) });
});
router.put('/listings/:id/rates', manager, validate({ params: idParam, body: z.object({ rules: z.array(rateRule).max(40) }) }), async (req, res) => {
  await partner.ownListing(req, req.valid.params.id);
  res.json({ items: await partner.setRates(req, req.valid.params.id, req.valid.body.rules) });
});

// calendar and blocks
router.get('/listings/:id/calendar', validate({ params: idParam, query: z.object({ from: date, to: date }) }), async (req, res) => {
  await partner.ownListing(req, req.valid.params.id);
  res.json({ days: await partner.calendar(req.valid.params.id, req.valid.query.from, req.valid.query.to) });
});
router.post('/listings/:id/blocks', manager, validate({ params: idParam, body: withDateRange({ startDate: date, endDate: date, qty: z.number().int().min(1).max(500).default(1), reason: z.string().trim().max(200).optional() }) }), async (req, res) => {
  await partner.ownListing(req, req.valid.params.id);
  res.status(201).json(await partner.createBlock(req, req.valid.params.id, req.valid.body));
});
router.delete('/listings/:id/blocks/:blockId', manager, validate({ params: idParam.extend({ blockId: uuid }) }), async (req, res) => {
  await partner.ownListing(req, req.valid.params.id);
  await partner.removeBlock(req, req.valid.params.id, req.valid.params.blockId);
  res.status(204).end();
});

// ───────────────────────── bikes: fleet units ─────────────────────────
router.get('/vehicles', validate({ query: z.object({ listingId: uuid.optional(), outletId: uuid.optional() }) }), async (req, res) => res.json({ items: await partner.listUnits(req, req.valid.query) }));
router.post(
  '/vehicles',
  manager,
  validate({ body: z.object({ listingId: uuid, label: z.string().trim().min(2).max(30), attrs: z.object({ insuranceExpiry: date.optional(), permitExpiry: date.optional() }).passthrough().optional() }) }),
  async (req, res) => res.status(201).json(await partner.createUnit(req, req.valid.body)),
);
router.put('/vehicles/:id', manager, validate({ params: idParam, body: z.object({ label: z.string().trim().min(2).max(30).optional(), status: z.enum(['active', 'blocked', 'service', 'retired']).optional(), attrs: z.record(z.any()).optional() }) }), async (req, res) => {
  res.json(await partner.updateUnit(req, req.valid.params.id, req.valid.body));
});
router.post('/vehicles/:id/service', manager, validate({ params: idParam, body: z.object({ note: z.string().trim().max(300).optional(), from: date.optional(), until: date.optional() }) }), async (req, res) => {
  res.json(await partner.logService(req, req.valid.params.id, req.valid.body));
});
router.get('/fleet/live', async (req, res) => res.json({ items: await partner.fleetLive(outletScope(req, 'bl.outlet_id')) }));

// handovers and returns
const condition = z.object({
  photoIds: z.array(uuid).min(1).max(8),
  odometerKm: z.number().int().min(0).max(500000).optional(),
  fuelLevel: z.enum(['empty', 'quarter', 'half', 'three_quarter', 'full']).optional(),
  helmetOk: z.boolean().optional(),
  flaggedAreas: z.array(z.enum(['front', 'back', 'left', 'right'])).max(4).optional(),
  note: z.string().trim().max(1000).optional(),
});
const bikeScope = (req) => outletScope(req, 'bl.outlet_id');

router.get('/handovers', async (req, res) => res.json({ items: await handover.dueHandovers(bikeScope(req)) }));
router.post('/handovers/:lineId/assign', validate({ params: lineParam, body: z.object({ unitId: uuid }) }), async (req, res) => {
  res.json(await handover.assignUnit(req.valid.params.lineId, req.valid.body.unitId, bikeScope(req)));
});
router.post('/handovers/:lineId/condition', validate({ params: lineParam, body: condition.omit({ flaggedAreas: true }) }), async (req, res) => {
  res.status(201).json(await handover.recordCondition(req.valid.params.lineId, 'handover', req.valid.body, bikeScope(req), req.auth));
});
router.post('/returns/:lineId/condition', validate({ params: lineParam, body: condition }), async (req, res) => {
  res.status(201).json(await handover.recordCondition(req.valid.params.lineId, 'return', req.valid.body, bikeScope(req), req.auth));
});
router.post(
  '/returns/:lineId/claim',
  manager,
  validate({ params: lineParam, body: z.object({ amountPaise: paise.refine((n) => n > 0, 'Enter an amount'), description: z.string().trim().min(5).max(1000), evidenceIds: z.array(uuid).max(8).default([]) }) }),
  async (req, res) => res.status(201).json(await handover.fileClaim(req.valid.params.lineId, req.valid.body, bikeScope(req), req.auth)),
);

// ───────────────────────── hotel: front desk ─────────────────────────
const stayScope = (req) => outletScope(req, 'bl.outlet_id');
router.get('/front-desk', validate({ query: z.object({ date: date.default(() => todayIST()) }) }), async (req, res) => res.json({ items: await stays.frontDesk(stayScope(req), req.valid.query.date) }));
router.post('/stays/:lineId/check-in', validate({ params: lineParam }), async (req, res) => res.json(await stays.checkIn(req.valid.params.lineId, stayScope(req))));
router.post('/stays/:lineId/check-out', validate({ params: lineParam }), async (req, res) => res.json(await stays.checkOut(req.valid.params.lineId, stayScope(req))));
router.post('/stays/:lineId/no-show', validate({ params: lineParam }), async (req, res) => res.json(await stays.noShow(req.valid.params.lineId, stayScope(req))));
router.get('/stays/:lineId/form-c', manager, validate({ params: lineParam }), async (req, res) => res.json(await stays.formC(req.valid.params.lineId, stayScope(req))));

// ───────────────────────── parking ─────────────────────────
router.get('/lots/occupancy', async (req, res) => res.json({ items: await parking.occupancy(outletScope(req, 'l.outlet_id')) }));
router.post('/passes/scan', validate({ body: z.object({ token: z.string().min(20).max(120) }) }), async (req, res) => res.json(await parking.scan(req.valid.body.token, outletScope(req, 'bl.outlet_id'))));
router.post('/sessions/:id/overstay', manager, validate({ params: idParam, body: z.object({ amountPaise: paise }) }), async (req, res) => {
  res.json(await parking.settleOverstay(req.valid.params.id, req.valid.body.amountPaise, outletScope(req, 'bl.outlet_id')));
});

// ───────────────────────── bookings, reviews, team, money ─────────────────────────
router.get(
  '/bookings',
  validate({ query: z.object({ status: z.enum(['confirmed', 'active', 'completed', 'cancelled', 'no_show']).optional(), kind: z.enum(['room', 'bike', 'parking']).optional(), from: date.optional(), to: date.optional() }).and(pageQuery) }),
  async (req, res) => res.json(await partner.listBookings(outletScope(req, 'bl.outlet_id'), req.valid.query)),
);

router.get('/reviews', validate({ query: pageQuery }), async (req, res) => res.json(await support.listOutletReviews(outletScope(req, 'r.outlet_id'), req.valid.query)));
router.post('/reviews/:id/reply', manager, validate({ params: idParam, body: z.object({ reply: z.string().trim().min(2).max(1000) }) }), async (req, res) => {
  res.json(await support.replyToReview(req.valid.params.id, req.valid.body.reply, outletScope(req, 'r.outlet_id')));
});

router.get('/staff', manager, async (req, res) => res.json({ items: await partner.listStaff(req.partner.id) }));
router.post('/staff', owner, validate({ body: z.object({ phone, email: email.optional(), fullName: z.string().trim().max(100).optional(), role: z.enum(['manager', 'staff']), outletIds: z.array(uuid).max(50).optional() }) }), async (req, res) => {
  res.status(201).json(await partner.inviteStaff(req, req.valid.body));
});
router.put('/staff/:id', owner, validate({ params: idParam, body: z.object({ role: z.enum(['manager', 'staff']).optional(), outletIds: z.array(uuid).max(50).optional() }) }), async (req, res) => {
  res.json(await partner.changeStaff(req, req.valid.params.id, req.valid.body));
});
router.delete('/staff/:id', owner, validate({ params: idParam }), async (req, res) => {
  await partner.removeStaff(req, req.valid.params.id);
  res.status(204).end();
});

router.get('/payouts', manager, requireApproved, async (req, res) => res.json({ items: await partner.listPayouts(req.partner.id) }));
router.get('/payouts/:id', manager, validate({ params: idParam }), async (req, res) => res.json(await partner.getPayout(req.partner.id, req.valid.params.id)));
router.get('/statements/:id', manager, validate({ params: idParam }), async (req, res) => {
  res.type('text/csv').attachment(`statement-${req.valid.params.id}.csv`).send(await partner.payoutStatement(req.partner.id, req.valid.params.id));
});

export default router;
