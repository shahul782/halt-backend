
import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';

import { env } from './config/env.js';
import { pool } from './core/db.js';
import { errorHandler, notFoundHandler } from './core/errors.js';
import { logger } from './core/logger.js';
import { apiLimiter } from './core/rate-limit.js';

import hooks from './routes/hooks.js';
import ops from './routes/ops.js';
import partner from './routes/partner.js';
import tourist from './routes/tourist.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const id = req.headers['x-request-id'] || crypto.randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      customLogLevel: (_req, res, err) =>
        err || res.statusCode >= 500
          ? 'error'
          : res.statusCode >= 400
            ? 'warn'
            : 'info',
      autoLogging: {
        ignore: (req) =>
          req.url === '/healthz' || req.url === '/readyz',
      },
    }),
  );

  app.use(helmet());

  app.use(
    cors({
      origin: env.corsOrigins.length ? env.corsOrigins : false,
      allowedHeaders: [
        'Authorization',
        'Content-Type',
        'Idempotency-Key',
        'X-Partner-Id',
        'X-Request-Id',
      ],
      exposedHeaders: [
        'Idempotent-Replay',
        'Retry-After',
        'RateLimit',
        'RateLimit-Policy',
        'X-Request-Id',
      ],
      maxAge: 600,
    }),
  );

  // Preserve the raw request body for webhook signature verification.
  app.use(
    express.json({
      limit: '100kb',
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );


  // Root endpoint
  app.get('/', (_req, res) => {
    res.status(200).json({
      ok: true,
      name: 'Halt API',
      message: 'API is running',
      endpoints: {
        health: '/healthz',
        readiness: '/readyz',
        hooks: '/v1/hooks',
        tourist: '/v1/t',
        partner: '/v1/p',
        operations: '/v1/ops',
      },
    });
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });


  app.get('/readyz', async (_req, res) => {
    try {
      await pool.query('select 1');
      res.json({ ok: true });
    } catch (err) {
      logger.error(
        { err },
        'readiness check failed: database unreachable',
      );
      res.status(503).json({ ok: false });
    }
  });

  app.use('/v1/hooks', hooks);
  app.use('/v1/t', apiLimiter, tourist);
  app.use('/v1/p', apiLimiter, partner);
  app.use('/v1/ops', apiLimiter, ops);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return app;
}

// Vercel uses this default export as the Express server.
// Vercel serverless handler
const app = createApp();

export default function handler(req, res) {
  return app(req, res);
}
