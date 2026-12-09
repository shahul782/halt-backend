import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { hmac } from '../core/tokens.js';

/**
 * Object storage port. The API never touches file bytes: it hands the client a
 * short-lived signed upload URL and stores only the object key.
 * This implementation signs with HMAC; replace `signedUploadUrl` with an S3 or
 * GCS presign call in production.
 */
export const newKey = (folder, ext = 'jpg') => `${folder}/${crypto.randomUUID()}.${ext}`;

export function signedUploadUrl(key, contentType, ttlSeconds = 600) {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const signature = hmac(env.STORAGE_SIGNING_SECRET, `${key}|${contentType}|${expires}`);
  const url = `${env.STORAGE_BASE_URL}/${key}?expires=${expires}&type=${encodeURIComponent(contentType)}&sig=${signature}`;
  return { url, expiresAt: new Date(expires * 1000).toISOString() };
}
