import { logger } from './logger.js';
import { pool, q1 } from './db.js';
import { sha256 } from './tokens.js';
import { badRequest, conflict, unprocessable } from './errors.js';

/**
 * Makes a POST safe to retry. The client sends an Idempotency-Key header.
 * - First call: the handler runs and its response is stored.
 * - Same key and same body: the stored response is returned, the handler does not run.
 * - Same key and a different body: 422, because the client reused a key by mistake.
 * - Same key while the first call is still running: 409, the client should wait and retry.
 * A 5xx response is not stored, so the client can retry after a server fault.
 */
export function idempotent({ required = true } = {}) {
  return async (req, res, next) => {
    try {
      const key = req.headers['idempotency-key'];
      if (!key) {
        if (required) throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
        return next();
      }
      if (String(key).length > 120) throw badRequest('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key is too long');

      const scope = req.auth?.userId ?? 'anonymous';
      const route = `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`;
      const hash = sha256(JSON.stringify(req.body ?? {}));

      const inserted = await q1(
        pool,
        `insert into idempotency_keys (key, scope, route, request_hash, status_code)
         values ($1, $2, $3, $4, 0)
         on conflict (key, scope, route) do nothing
         returning key`,
        [key, scope, route, hash],
      );

      if (!inserted) {
        const prior = await q1(pool, 'select request_hash, status_code, response from idempotency_keys where key=$1 and scope=$2 and route=$3', [key, scope, route]);
        if (prior.request_hash !== hash) throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This key was already used with a different request');
        if (prior.status_code === 0) throw conflict('REQUEST_IN_PROGRESS', 'The first request is still running, retry shortly');
        res.set('Idempotent-Replay', 'true');
        return res.status(prior.status_code).json(prior.response);
      }

      const json = res.json.bind(res);
      res.json = (body) => {
        const done =
          res.statusCode >= 500
            ? pool.query('delete from idempotency_keys where key=$1 and scope=$2 and route=$3', [key, scope, route])
            : pool.query('update idempotency_keys set status_code=$4, response=$5 where key=$1 and scope=$2 and route=$3', [key, scope, route, res.statusCode, JSON.stringify(body)]);
        done.catch((err) => (req.log ?? logger).error({ err, key, route }, 'idempotency record update failed'));
        return json(body);
      };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
