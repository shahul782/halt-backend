/**
 * Opaque cursors. Lists that follow a time order use a keyset cursor
 * (created_at, id), which stays correct while rows are added. Ranked search
 * results use an offset cursor, because rank has no stable key.
 */
const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const dec = (s) => {
  try {
    return JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
};

export const encodeKeyset = (row) => enc({ t: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at, i: row.id });
export const decodeKeyset = (cursor) => {
  if (!cursor) return { t: null, i: null };
  const v = dec(cursor);
  return v?.t && v?.i ? v : { t: null, i: null };
};

export const encodeOffset = (offset) => enc({ o: offset });
export const decodeOffset = (cursor) => {
  const v = cursor ? dec(cursor) : null;
  return Number.isInteger(v?.o) && v.o >= 0 ? v.o : 0;
};

/**
 * Takes `limit + 1` rows fetched in (created_at desc, id desc) order and returns
 * { items, nextCursor }.
 */
export function keysetPage(rows, limit) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore ? encodeKeyset(items[items.length - 1]) : null };
}

/** WHERE fragment for keyset paging, `t` and `i` are the two bound parameter numbers. */
export const keysetWhere = (alias, t, i) => `($${t}::timestamptz is null or (${alias}.created_at, ${alias}.id) < ($${t}::timestamptz, $${i}::uuid))`;
