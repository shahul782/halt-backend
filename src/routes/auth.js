import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../core/auth.js';
import { authLimiter } from '../core/rate-limit.js';
import { validate } from '../core/validate.js';
import { email, password, phone } from '../core/schemas.js';
import * as auth from '../modules/auth/service.js';

const code = z.string().regex(/^\d{6}$/, 'Enter the 6 digit code');
const token = z.object({ refreshToken: z.string().min(20).max(200) });
const fullName = z.string().trim().min(2, 'Enter your full name').max(100);

/**
 * Same routes for every audience.
 * OTP login:       /auth/otp, /auth/verify
 * Password login:  /auth/register (tourist, partner), /auth/login, /auth/forgot-password,
 *                  /auth/set-password, /auth/change-password
 * Sessions:        /auth/refresh, /auth/logout
 * Ops signs in with email, everyone else with a phone number (or email for password login).
 */
export function authRoutes(audience) {
  const r = Router();
  const id = audience === 'ops' ? { email } : { phone };

  // ── OTP (unchanged) ──
  // r.post('/auth/otp', authLimiter, validate({ body: z.object(id) }), async (req, res) => {
  //   res.json(await auth.requestOtp({ audience, ...req.valid.body }));
  // });

  r.post('/auth/otp', authLimiter, validate({ body: z.object(id) }), async (req, res) => {
  res.json(await auth.requestOtp({ audience, ...req.valid.body }));
});

  r.post('/auth/verify', authLimiter, validate({ body: z.object({ ...id, code }) }), async (req, res) => {
    res.json(await auth.verifyOtp({ audience, ...req.valid.body }));
  });

  // ── Password ──
  if (audience !== 'ops') {
    // Partners can create their hotel / parking / bike shop profile in the same call.
    const business = z.object({ kind: z.enum(['hotel', 'bike_shop', 'parking']), businessName: z.string().trim().min(2).max(120) });
    const body = z.object({ fullName, email, phone, password, ...(audience === 'partner' ? { business: business.optional() } : {}) });
    r.post('/auth/register', authLimiter, validate({ body }), async (req, res) => {
      res.status(201).json(await auth.register({ audience, ...req.valid.body }));
    });
  }

  r.post(
    '/auth/login',
    authLimiter,
    validate({ body: z.object({ identifier: z.string().trim().min(3).max(120), password: z.string().min(1).max(128) }) }),
    async (req, res) => {
      res.json(await auth.loginWithPassword({ audience, ...req.valid.body }));
    },
  );

  r.post('/auth/forgot-password', authLimiter, validate({ body: z.object({ email }) }), async (req, res) => {
    res.json(await auth.forgotPassword({ audience, ...req.valid.body }));
  });

  // Used for both "reset my password" and "you were invited, choose a password".
  r.post('/auth/set-password', authLimiter, validate({ body: z.object({ token: z.string().min(20).max(200), password }) }), async (req, res) => {
    res.json(await auth.setPassword({ audience, ...req.valid.body }));
  });

  r.post(
    '/auth/change-password',
    authenticate(audience),
    validate({ body: z.object({ currentPassword: z.string().max(128).optional(), newPassword: password }) }),
    async (req, res) => {
      res.json(await auth.changePassword(req.auth.userId, req.valid.body));
    },
  );

  // ── Sessions (unchanged) ──
  r.post('/auth/refresh', authLimiter, validate({ body: token }), async (req, res) => {
    res.json(await auth.refresh(req.valid.body.refreshToken));
  });

  r.post('/auth/logout', validate({ body: token }), async (req, res) => {
    await auth.logout(req.valid.body.refreshToken);
    res.status(204).end();
  });

  return r;
}
