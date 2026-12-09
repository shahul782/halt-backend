/** An error the client is allowed to see. `code` is a stable machine string. Kept free of imports so pure modules can use it. */
export class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const badRequest = (code, message, extra) => new AppError(400, code, message, extra);
export const unauthorized = (code = 'UNAUTHORIZED', message = 'Sign in to continue') => new AppError(401, code, message);
export const forbidden = (code = 'FORBIDDEN', message = 'You do not have access to this') => new AppError(403, code, message);
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code, message, extra) => new AppError(409, code, message, extra);
export const unprocessable = (code, message, extra) => new AppError(422, code, message, extra);
export const tooMany = (code, message) => new AppError(429, code, message);
