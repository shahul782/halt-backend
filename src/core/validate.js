/**
 * validate({ body, query, params }) parses each part with a zod schema and puts
 * the result on req.valid. Handlers read req.valid, never the raw request, so an
 * unvalidated field can never reach a query.
 */
export const validate = (schemas) => (req, _res, next) => {
  try {
    req.valid = {};
    if (schemas.params) req.valid.params = schemas.params.parse(req.params);
    if (schemas.query) req.valid.query = schemas.query.parse(req.query);
    if (schemas.body) req.valid.body = schemas.body.parse(req.body ?? {});
    next();
  } catch (err) {
    next(err);
  }
};
