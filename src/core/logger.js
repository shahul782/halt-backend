import pino from 'pino';
import { env } from '../config/env.js';

/** Error serializer: keeps the stack plus the Postgres / app fields that explain *why* it failed. */
const serializeErr = (err) => {
  if (!err || typeof err !== 'object') return err;
  const out = pino.stdSerializers.err(err);
  if (err.code !== undefined) out.errCode = err.code; // not `code`: that key is redacted (OTP codes)
  for (const k of ['status', 'detail', 'constraint', 'table', 'column', 'routine']) {
    if (err[k] !== undefined) out[k] = err[k];
  }
  if (err.extra && Object.keys(err.extra).length) out.extra = err.extra;
  return out;
};

export const logger = pino({
  serializers: { err: serializeErr },
  level: env.NODE_ENV === 'test' ? 'silent' : env.isProd ? 'info' : 'debug',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-razorpay-signature"]',
      '*.password',
      '*.refreshToken',
      '*.code',
      '*.otp',
      '*.newPassword',
      '*.currentPassword',
    ],
    censor: '[redacted]',
  },
  ...(env.isProd ? {} : { transport: { target: 'pino-pretty', options: { colorize: true } } }),
});
