import rateLimit from 'express-rate-limit';

const handler = (req, res) =>
  res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly', retryable: true } });

const make = (windowMs, limit) => rateLimit({ windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false, handler });

/** Login code requests and verification. Tight, because each one can send an SMS. */
export const authLimiter = make(60_000, 10);
/** Search is the heaviest read. */
export const searchLimiter = make(60_000, 90);
/** Everything else, per client address. */
export const apiLimiter = make(60_000, 300);
