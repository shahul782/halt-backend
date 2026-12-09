import { pool, q, q1 } from '../../core/db.js';
import { newKey, signedUploadUrl } from '../../adapters/storage.js';
import { notFound } from '../../core/errors.js';

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };

/**
 * Registers a document and returns a signed URL the client uploads to directly.
 * The file bytes never pass through this API.
 */
export async function createUpload({ userId, partnerId = null, kind, contentType, expiresOn = null, bookingId = null }) {
  const key = newKey(`${kind}/${userId}`, EXT[contentType]);
  const doc = await q1(
    pool,
    `insert into documents (owner_user_id, partner_id, booking_id, kind, storage_key, expires_on) values ($1,$2,$3,$4,$5,$6) returning id, kind, status, expires_on`,
    [userId, partnerId, bookingId, kind, key, expiresOn],
  );
  const upload = signedUploadUrl(key, contentType);
  return { document: { id: doc.id, kind: doc.kind, status: doc.status, expiresOn: doc.expires_on }, upload: { method: 'PUT', ...upload, contentType } };
}

export const listMine = (userId) =>
  q(pool, `select id, kind, status, expires_on, reject_reason, created_at from documents where owner_user_id=$1 and kind in ('id_proof','licence') order by created_at desc`, [userId]);

export async function requireOwned(db, userId, documentIds) {
  if (documentIds.length === 0) return;
  const rows = await q(db, 'select id from documents where id = any($1::uuid[]) and owner_user_id=$2', [documentIds, userId]);
  if (rows.length !== new Set(documentIds).size) throw notFound('Document');
}

/** Ops verification of ID proofs, licences and KYC. */
export async function setVerification(db, docId, { status, reason = null, actorId }) {
  const doc = await q1(db, `update documents set status=$2, reject_reason=$3, verified_by=$4 where id=$1 returning id, kind, status, owner_user_id`, [docId, status, reason, actorId]);
  if (!doc) throw notFound('Document');
  return doc;
}
