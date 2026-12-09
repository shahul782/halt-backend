import crypto from 'node:crypto';

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 48) => crypto.randomBytes(bytes).toString('base64url');

export const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Pass that a guest shows at the desk or the lot gate. Signed, so it cannot be guessed. */
export function makePassToken(secret, lineId) {
  return `${lineId}.${hmac(secret, `pass:${lineId}`).slice(0, 20)}`;
}

/** Returns the line id when the signature matches, otherwise null. */
export function readPassToken(secret, token) {
  const [lineId, sig] = String(token ?? '').split('.');
  if (!lineId || !sig) return null;
  return safeEqual(sig, hmac(secret, `pass:${lineId}`).slice(0, 20)) ? lineId : null;
}
