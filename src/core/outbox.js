/**
 * Transactional outbox. Call emit() with the same client that changes the booking,
 * so the event exists if and only if the change committed. A worker delivers it.
 */
export async function emit(db, topic, aggregateId, payload = {}) {
  await db.query('insert into outbox_events (topic, aggregate_id, payload) values ($1, $2, $3)', [
    topic,
    String(aggregateId),
    JSON.stringify(payload),
  ]);
}
