import { ZodError } from 'zod';
import { AppError, badRequest, conflict, unprocessable } from './app-error.js';

export * from './app-error.js';

/** Postgres error codes we translate into client-facing errors. */
const PG_MAP = {
  '23P01': () => conflict('UNIT_UNAVAILABLE', 'That unit is no longer available for these dates'),
  '23505': () => conflict('DUPLICATE', 'This already exists'),
  '23503': () => conflict('REFERENCE_INVALID', 'A referenced record does not exist'),
  '23514': () => unprocessable('CONSTRAINT_FAILED', 'A value is outside the allowed range'),
  '22P02': () => badRequest('BAD_FORMAT', 'A value has the wrong format'),
};

export function toAppError(err) {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    const first = err.issues[0];
    return new AppError(422, 'VALIDATION_FAILED', first?.message ?? 'Invalid input', {
      field: first?.path?.join('.') || undefined,
      issues: err.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    });
  }
  if (err?.type === 'entity.parse.failed') return badRequest('BAD_JSON', 'Request body is not valid JSON');
  if (err?.type === 'entity.too.large') return new AppError(413, 'BODY_TOO_LARGE', 'Request body is too large');
  if (err?.code && PG_MAP[err.code]) return PG_MAP[err.code]();
  return null;
}

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}`, retryable: false } });
}

export function errorHandler(log) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    const app = toAppError(err);
    const logger = req.log ?? log;
    const ctx = {
      err,
      method: req.method,
      path: req.originalUrl?.split('?')[0],
      userId: req.auth?.userId,
      partnerId: req.partner?.id,
      status: app?.status ?? 500,
      code: app?.code ?? 'INTERNAL',
    };
    if (app) {
      // 4xx are the client's doing -> warn; a mapped 5xx or DB-constraint error still needs eyes -> error.
      if (app.status >= 500) logger.error(ctx, `request failed: ${app.code}`);
      else logger.warn({ ...ctx, err: err instanceof AppError ? undefined : err, reason: app.message }, `request rejected: ${app.code}`);
      return res.status(app.status).json({
        error: {
          code: app.code,
          message: app.message,
          ...(app.extra.field ? { field: app.extra.field } : {}),
          ...(app.extra.issues ? { issues: app.extra.issues } : {}),
          ...(app.extra.details ? { details: app.extra.details } : {}),
          retryable: app.status === 429 || app.status >= 500,
        },
      });
    }
    logger.error(ctx, 'unhandled error');
    return res.status(500).json({
      error: { code: 'INTERNAL', message: 'Something went wrong on our side', retryable: true },
    });
  };
}
