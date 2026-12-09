import { Router } from 'express';
import { z } from 'zod';
import { authenticate, opsIpAllowlist, requireOpsRole } from '../core/auth.js';
import { date, email, idParam, pageQuery, paise, uuid } from '../core/schemas.js';
import { validate } from '../core/validate.js';
import { authRoutes } from './auth.js';
import * as ops from '../modules/ops/service.js';
import * as docs from '../modules/documents/service.js';
import * as fleet from '../modules/fleet/service.js';
import * as handover from '../modules/handover/service.js';
import * as support from '../modules/support/service.js';
import { audit } from '../core/audit.js';
import { pool } from '../core/db.js';

const router = Router();
router.use(opsIpAllowlist);
router.use(authRoutes('ops'));
router.use(authenticate('ops'));

const role = requireOpsRole;
const before = z.coerce.number().int().positive().optional();
const limit = z.coerce.number().int().min(1).max(100).default(50);

// ───────────────────────── command center ─────────────────────────
router.get('/overview', async (_req, res) => res.json(await ops.overview()));
router.get('/alerts', async (_req, res) => res.json(await ops.alerts()));
router.get('/search', validate({ query: z.object({ q: z.string().trim().min(2).max(60) }) }), async (req, res) => res.json(await ops.search(req.valid.query.q)));

// ───────────────────────── onboarding and partners ─────────────────────────
router.get('/onboarding/queue', role('onboarding'), async (_req, res) => res.json({ items: await ops.onboardingQueue() }));
router.post('/onboarding/:id/approve', role('onboarding'), validate({ params: idParam, body: z.object({ note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await ops.decideOnboarding(req, req.valid.params.id, { decision: 'approve', note: req.valid.body.note }));
});
router.post('/onboarding/:id/reject', role('onboarding'), validate({ params: idParam, body: z.object({ note: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await ops.decideOnboarding(req, req.valid.params.id, { decision: 'reject', note: req.valid.body.note }));
});

router.get('/partners', role('support', 'onboarding'), validate({ query: z.object({ status: z.enum(['draft', 'pending', 'approved', 'rejected', 'suspended']).optional(), kind: z.enum(['hotel', 'bike_shop', 'parking']).optional() }) }), async (req, res) => {
  res.json({ items: await ops.listPartners(req.valid.query) });
});
router.put('/partners/:id/status', role('support'), validate({ params: idParam, body: z.object({ status: z.enum(['approved', 'suspended']), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await ops.setPartnerStatus(req, req.valid.params.id, req.valid.body));
});

// ───────────────────────── documents ─────────────────────────
router.get('/documents/pending', role('support', 'onboarding'), async (_req, res) => res.json({ items: await ops.pendingDocuments() }));
router.post('/documents/:id/verify', role('support', 'onboarding'), validate({ params: idParam }), async (req, res) => {
  const d = await docs.setVerification(pool, req.valid.params.id, { status: 'verified', actorId: req.auth.userId });
  await audit(pool, req, { action: 'document.verify', entity: 'document', entityId: d.id });
  res.json(d);
});
router.post('/documents/:id/reject', role('support', 'onboarding'), validate({ params: idParam, body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  const d = await docs.setVerification(pool, req.valid.params.id, { status: 'rejected', reason: req.valid.body.reason, actorId: req.auth.userId });
  await audit(pool, req, { action: 'document.reject', entity: 'document', entityId: d.id, reason: req.valid.body.reason });
  res.json(d);
});

// ───────────────────────── bookings, disputes, refunds ─────────────────────────
const refParam = z.object({ id: z.string().min(3).max(40) });
router.get('/bookings/:id', role('support', 'finance'), validate({ params: refParam }), async (req, res) => res.json(await ops.getBooking(req.valid.params.id)));
router.post('/bookings/:id/override', role('support'), validate({ params: idParam, body: z.object({ lineId: uuid, status: z.enum(['completed', 'no_show', 'cancelled']), reason: z.string().trim().min(5).max(300) }) }), async (req, res) => {
  res.json(await ops.overrideLine(req, req.valid.params.id, req.valid.body));
});

router.get('/disputes', role('support', 'finance'), validate({ query: z.object({ status: z.enum(['open', 'upheld', 'rejected']).optional() }) }), async (req, res) => res.json({ items: await handover.listClaims(req.valid.query) }));
router.post('/disputes/:id/decide', role('support'), validate({ params: idParam, body: z.object({ decision: z.enum(['upheld', 'rejected']), amountPaise: paise.optional(), note: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const out = await handover.decideClaim(req.valid.params.id, req.valid.body, req.auth.userId);
  await audit(pool, req, { action: 'claim.decide', entity: 'damage_claim', entityId: req.valid.params.id, after: out, reason: req.valid.body.note });
  res.json(out);
});

router.post('/refunds', role('support', 'finance'), validate({ body: z.object({ bookingId: uuid, lineId: uuid.optional(), amountPaise: paise.refine((n) => n > 0, 'Enter an amount'), reason: z.string().trim().min(5).max(300) }) }), async (req, res) => {
  res.status(201).json(await ops.createRefund(req, req.valid.body));
});

// ───────────────────────── support tickets ─────────────────────────
router.get('/tickets', role('support'), validate({ query: z.object({ status: z.enum(['open', 'in_progress', 'answered', 'closed']).optional() }).and(pageQuery) }), async (req, res) => res.json(await ops.listTickets(req.valid.query)));
router.get('/tickets/:id', role('support'), validate({ params: idParam }), async (req, res) => res.json(await support.getTicket(req.valid.params.id)));
router.put('/tickets/:id', role('support'), validate({ params: idParam, body: z.object({ status: z.enum(['open', 'in_progress', 'answered', 'closed']).optional(), assignedTo: uuid.optional() }) }), async (req, res) => {
  res.json(await ops.updateTicket(req, req.valid.params.id, req.valid.body));
});
router.post('/tickets/:id/messages', role('support'), validate({ params: idParam, body: z.object({ body: z.string().trim().min(1).max(3000) }) }), async (req, res) => {
  res.status(201).json(await support.addMessage(req.valid.params.id, { userId: req.auth.userId, kind: 'ops', body: req.valid.body.body }));
});

// ───────────────────────── pricing ─────────────────────────
router.get('/pricing/rules', role('finance'), async (_req, res) => res.json({ items: await ops.listPricingRules() }));
router.post(
  '/pricing/rules',
  role('admin'),
  validate({
    body: z
      .object({
        kind: z.enum(['commission', 'bundle', 'uplift']),
        listingKind: z.enum(['room', 'bike', 'parking']).optional(),
        valueBps: z.number().int().min(-5000).max(20000).optional(),
        valuePaise: paise.optional(),
        startsOn: date.optional(),
        endsOn: date.optional(),
        reason: z.string().trim().min(3).max(300),
      })
      .refine((r) => (r.kind === 'bundle' ? r.valuePaise !== undefined : r.valueBps !== undefined), { message: 'This rule type is missing its value' })
      .refine((r) => r.kind !== 'commission' || (r.listingKind && r.valueBps >= 0 && r.valueBps <= 5000), { message: 'Commission needs a listing kind and 0 to 5000 bps', path: ['valueBps'] }),
  }),
  async (req, res) => res.status(201).json(await ops.createPricingRule(req, req.valid.body)),
);
router.put('/pricing/rules/:id', role('admin'), validate({ params: idParam, body: z.object({ valueBps: z.number().int().min(-5000).max(20000).optional(), valuePaise: paise.optional(), endsOn: date.optional(), active: z.boolean().optional(), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await ops.updatePricingRule(req, req.valid.params.id, req.valid.body));
});

// ───────────────────────── money ─────────────────────────
router.get('/ledger', role('finance'), validate({ query: z.object({ account: z.string().max(80).optional(), bookingId: uuid.optional(), before, limit }) }), async (req, res) => res.json(await ops.listLedger(req.valid.query)));
router.get('/ledger/balances', role('finance'), async (_req, res) => res.json({ items: await ops.partnerBalances() }));
router.get('/ledger/:txnId', role('finance'), validate({ params: z.object({ txnId: uuid }) }), async (req, res) => res.json({ entries: await ops.ledgerTxn(req.valid.params.txnId) }));

router.get('/payouts', role('finance'), validate({ query: z.object({ status: z.enum(['pending', 'held', 'released']).optional() }) }), async (req, res) => res.json({ items: await ops.listPayouts(req.valid.query) }));
router.post('/payouts/generate', role('finance'), validate({ body: z.object({ periodStart: date, periodEnd: date }).refine((v) => v.periodEnd >= v.periodStart, { message: 'End must not be before start', path: ['periodEnd'] }) }), async (req, res) => {
  res.status(201).json(await ops.generatePayouts(req, req.valid.body));
});
router.post('/payouts/:id/release', role('finance'), validate({ params: idParam }), async (req, res) => res.json(await ops.releasePayout(req, req.valid.params.id)));
router.post('/payouts/:id/hold', role('finance'), validate({ params: idParam, body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => res.json(await ops.holdPayout(req, req.valid.params.id, req.valid.body.reason)));

router.get('/exports/bookings', role('finance'), validate({ query: z.object({ from: date, to: date }) }), async (req, res) => {
  res.type('text/csv').attachment(`bookings-${req.valid.query.from}-${req.valid.query.to}.csv`).send(await ops.exportBookings(req, req.valid.query));
});

// ───────────────────────── fleet and geofence ─────────────────────────
router.get('/fleet/violations', role('support'), async (_req, res) => res.json({ items: await fleet.violations() }));
router.post('/fleet/:id/immobilise', role('support'), validate({ params: idParam, body: z.object({ reason: z.string().trim().min(5).max(300) }) }), async (req, res) => {
  res.status(202).json(await ops.requestImmobilise(req, req.valid.params.id, req.valid.body.reason));
});
router.get('/approvals', role('admin'), async (_req, res) => res.json({ items: await ops.listApprovals() }));
router.post('/approvals/:id/:decision', role('admin'), validate({ params: idParam.extend({ decision: z.enum(['approve', 'reject']) }) }), async (req, res) => {
  res.json(await ops.decideApproval(req, req.valid.params.id, req.valid.params.decision));
});

// ───────────────────────── team and audit ─────────────────────────
router.get('/users', role('admin'), async (_req, res) => res.json({ items: await ops.listOpsUsers() }));
router.post('/users', role('admin'), validate({ body: z.object({ email, fullName: z.string().trim().min(2).max(100), role: z.enum(['support', 'finance', 'onboarding', 'admin']) }) }), async (req, res) => {
  res.status(201).json(await ops.createOpsUser(req, req.valid.body));
});
router.put('/users/:id', role('admin'), validate({ params: idParam, body: z.object({ role: z.enum(['support', 'finance', 'onboarding', 'admin']).optional(), status: z.enum(['active', 'suspended']).optional() }) }), async (req, res) => {
  res.json(await ops.updateOpsUser(req, req.valid.params.id, req.valid.body));
});
router.get('/audit', role('admin'), validate({ query: z.object({ entity: z.string().max(40).optional(), entityId: z.string().max(60).optional(), actorId: uuid.optional(), before, limit }) }), async (req, res) => {
  res.json(await ops.listAudit(req.valid.query));
});

export default router;
