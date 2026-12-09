import { logger } from './logger.js';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { forbidden, unauthorized } from './errors.js';

export const signAccessToken = (user) =>
  jwt.sign({ kind: user.kind, role: user.role ?? undefined }, env.JWT_ACCESS_SECRET, {
    subject: user.id,
    expiresIn: env.JWT_ACCESS_TTL,
    issuer: 'pondicherry-trips',
  });

/** Requires a valid access token issued for this audience (tourist, partner or ops). */
export const authenticate = (kind) => (req, _res, next) => {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(unauthorized());
  try {
    const claims = jwt.verify(token, env.JWT_ACCESS_SECRET, { issuer: 'pondicherry-trips' });
    if (claims.kind !== kind) return next(forbidden('WRONG_AUDIENCE', 'This token cannot be used here'));
    req.auth = { userId: claims.sub, kind: claims.kind, role: claims.role ?? null };
    return next();
  } catch (err) {
    const expired = err?.name === 'TokenExpiredError';
    (req.log ?? logger).warn({ err: { name: err?.name, message: err?.message }, path: req.originalUrl?.split('?')[0] }, expired ? 'auth: token expired' : 'auth: token invalid');
    return next(unauthorized(expired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID', expired ? 'Your session expired' : 'Invalid token'));
  }
};

/** Ops roles: support, finance, onboarding, admin. Admin passes every check. */
export const requireOpsRole =
  (...roles) =>
  (req, _res, next) => {
    if (req.auth?.role === 'admin' || roles.includes(req.auth?.role)) return next();
    return next(forbidden('ROLE_REQUIRED', `Requires one of: ${roles.join(', ')}`));
  };

/** Optional network restriction for the ops surface. Empty list means open. */
export const opsIpAllowlist = (req, _res, next) => {
  if (env.opsAllowlist.length === 0 || env.opsAllowlist.includes(req.ip)) return next();
  return next(forbidden('IP_NOT_ALLOWED', 'This network cannot reach the ops panel'));
};
