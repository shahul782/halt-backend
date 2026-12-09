import { logger } from '../core/logger.js';
import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { hmac, safeEqual } from '../core/tokens.js';
import { AppError } from '../core/app-error.js';

/**
 * Payment gateway port. The rest of the code only calls these methods, so the
 * provider can change without touching booking logic (anti-corruption layer).
 *
 * Without Razorpay keys the dev gateway is used: orders and refunds succeed locally
 * and the dev route POST /v1/hooks/dev/capture simulates the capture webhook.
 */
const dev = {
  name: 'dev',
  async createOrder({ amountPaise, receipt }) {
    return { orderId: `order_dev_${crypto.randomBytes(8).toString('hex')}`, amountPaise, receipt, keyId: 'dev' };
  },
  async refund({ amountPaise }) {
    return { refundId: `rfnd_dev_${crypto.randomBytes(8).toString('hex')}`, amountPaise };
  },
  async authoriseDeposit() {
    return { status: 'authorised', ref: `hold_dev_${crypto.randomBytes(8).toString('hex')}` };
  },
  async releaseDeposit() {
    return { ok: true };
  },
  async captureDeposit({ amountPaise }) {
    return { ok: true, amountPaise };
  },
};

const razorpayCall = async (path, body) => {
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) logger.error({ path, status: res.status, providerError: json?.error }, 'razorpay call failed');
  if (!res.ok) throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', json?.error?.description ?? 'Payment provider rejected the request');
  return json;
};

const razorpay = {
  name: 'razorpay',
  async createOrder({ amountPaise, receipt, notes }) {
    const o = await razorpayCall('/orders', { amount: amountPaise, currency: 'INR', receipt, notes });
    return { orderId: o.id, amountPaise, receipt, keyId: env.RAZORPAY_KEY_ID };
  },
  async refund({ providerPaymentId, amountPaise, receipt }) {
    const r = await razorpayCall(`/payments/${providerPaymentId}/refund`, { amount: amountPaise, receipt });
    return { refundId: r.id, amountPaise };
  },
  // UPI deposit holds depend on the provider's mandate product. Until that is wired,
  // the hold stays "pending" and a provider webhook (hold.authorised) completes it.
  async authoriseDeposit() {
    return { status: 'pending', ref: null };
  },
  async releaseDeposit() {
    throw new AppError(501, 'NOT_IMPLEMENTED', 'UPI deposit release is not wired to the provider yet');
  },
  async captureDeposit() {
    throw new AppError(501, 'NOT_IMPLEMENTED', 'UPI deposit capture is not wired to the provider yet');
  },
};

export const gateway = env.paymentsLive ? razorpay : dev;

/** Constant-time check of an HMAC-SHA256 hex signature over the raw request body. */
export function verifySignature(secret, rawBody, signature) {
  if (!rawBody || !signature) return false;
  return safeEqual(hmac(secret, rawBody), String(signature).replace(/^sha256=/, ''));
}
