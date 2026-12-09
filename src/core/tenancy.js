import { q, q1, pool } from './db.js';
import { forbidden, notFound, unauthorized, badRequest } from './errors.js';

/**
 * Resolves which partner business the caller is acting for and what role they hold.
 * A user in several businesses picks one with the X-Partner-Id header.
 * Sets req.partner = { id, kind, status, role, outletIds } where an empty outletIds
 * list means "every outlet of this partner".
 */
export async function partnerContext(req, _res, next) {
  try {
    if (!req.auth) throw unauthorized();
    const rows = await q(
      pool,
      `select ps.partner_id, ps.role, ps.outlet_ids, p.kind, p.status
         from partner_staff ps join partners p on p.id = ps.partner_id
        where ps.user_id = $1 and ps.removed_at is null
        order by p.created_at`,
      [req.auth.userId],
    );
    const wanted = req.headers['x-partner-id'];
    const row = wanted ? rows.find((r) => r.partner_id === wanted) : rows.length === 1 ? rows[0] : null;
    if (!row) {
      if (rows.length === 0) req.partner = null;
      else if (wanted) throw forbidden('NOT_A_MEMBER', 'You are not part of that business');
      else throw badRequest('PARTNER_REQUIRED', 'Send the X-Partner-Id header to choose a business');
    } else {
      req.partner = { id: row.partner_id, kind: row.kind, status: row.status, role: row.role, outletIds: row.outlet_ids ?? [] };
    }
    next();
  } catch (err) {
    next(err);
  }
}

/** Routes that need an existing business (everything except onboarding start). */
export const requirePartner = (req, _res, next) =>
  req.partner ? next() : next(forbidden('NO_BUSINESS', 'Create your business profile first'));

/** Routes that change what tourists can book need an approved business. */
export const requireApproved = (req, _res, next) =>
  req.partner?.status === 'approved' ? next() : next(forbidden('NOT_APPROVED', 'Your business is not approved yet'));

export const requirePartnerRole =
  (...roles) =>
  (req, _res, next) =>
    roles.includes(req.partner?.role) ? next() : next(forbidden('ROLE_REQUIRED', `Requires one of: ${roles.join(', ')}`));

/** Throws unless the outlet belongs to the caller's business and the caller may see it. */
export async function assertOutlet(req, outletId, db = pool) {
  const outlet = await q1(db, 'select id, partner_id, kind from outlets where id = $1', [outletId]);
  if (!outlet || outlet.partner_id !== req.partner.id) throw notFound('Outlet');
  const scoped = req.partner.outletIds;
  if (scoped.length > 0 && !scoped.includes(outletId)) throw forbidden('OUTLET_NOT_ALLOWED', 'You do not have access to this outlet');
  return outlet;
}

/**
 * Limits a query to the outlets the caller may see. `column` is the outlet id column.
 * Call `.at(n)` with the first free parameter number; it returns { sql, params }
 * to splice into a query: the params must be appended to the query's own, in order.
 */
export function outletScope(req, column) {
  return {
    at(start) {
      const parts = [`${column} in (select id from outlets where partner_id = $${start})`];
      const params = [req.partner.id];
      if (req.partner.outletIds.length > 0) {
        parts.push(`${column} = any($${start + 1}::uuid[])`);
        params.push(req.partner.outletIds);
      }
      return { sql: parts.join(' and '), params };
    },
  };
}
