/**
 * Writes an audit row in the caller's transaction. Used for every ops write and for
 * partner changes to money-affecting data (rates, bank details, staff).
 */
export async function audit(db, req, { action, entity, entityId = null, before = null, after = null, reason = null }) {
  await db.query(
    `insert into audit_log (actor_user_id, actor_role, action, entity, entity_id, before, after, reason, ip)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      req.auth?.userId ?? null,
      req.auth?.role ?? req.partner?.role ?? req.auth?.kind ?? null,
      action,
      entity,
      entityId ? String(entityId) : null,
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null,
      reason,
      req.ip ?? null,
    ],
  );
}
