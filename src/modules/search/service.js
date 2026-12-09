import { logger } from '../../core/logger.js';
import { pool, q, q1 } from '../../core/db.js';
import { notFound } from '../../core/errors.js';
import { decodeOffset, encodeOffset } from '../../core/pagination.js';
import { remaining } from '../inventory/service.js';
import { priceListing } from '../pricing/service.js';

const SORTS = {
  recommended: 'rating desc nulls last, review_count desc, l.id',
  price_asc: 'l.base_rate_paise asc, l.id',
  price_desc: 'l.base_rate_paise desc, l.id',
  rating: 'rating desc nulls last, l.id',
};

/**
 * Search across stays, bikes and parking. Only approved businesses with active
 * outlets appear, and a listing is returned only if it has `qty` free for every
 * day in the range. Ranked results page with an offset cursor.
 */
export async function search(kind, f) {
  const offset = decodeOffset(f.cursor);
  const params = [kind, f.startDate, f.endDate, f.qty];
  const where = [];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace('?', `$${params.length}`));
  };

  if (f.area) add('lower(o.area) = lower(?)', f.area);
  if (f.maxRatePaise) add('l.base_rate_paise <= ?', f.maxRatePaise);
  if (f.amenities?.length) add(`l.attrs->'amenities' @> ?::jsonb`, JSON.stringify(f.amenities));
  if (f.adults && kind === 'room') add('(l.max_adults is null or l.max_adults >= ?)', f.adults);
  if (f.vehicleType && kind === 'parking') add(`l.attrs->>'vehicleType' = ?`, f.vehicleType);

  params.push(f.limit + 1, offset);
  const rows = await q(
    pool,
    `select l.id, l.kind, l.name, l.base_rate_paise, l.attrs, l.deposit_paise,
            o.id as outlet_id, o.name as outlet_name, o.area, o.lat, o.lng, o.photos,
            cap.total - coalesce(used.qty, 0) as remaining,
            rv.rating, coalesce(rv.n, 0)::int as review_count
       from listings l
       join outlets o on o.id = l.outlet_id and o.status = 'active'
       join partners p on p.id = o.partner_id and p.status = 'approved'
      cross join lateral (
            select case when l.kind = 'parking' then l.capacity
                        else (select count(*) from units u where u.listing_id = l.id and u.status = 'active') end as total) cap
       left join lateral (
            select sum(c.qty) as qty from inventory_claims c
             where c.listing_id = l.id
               and (c.status = 'confirmed' or (c.status = 'held' and c.hold_expires_at > now()))
               and c.during && daterange($2::date, $3::date, '[)')) used on true
       left join lateral (
            select round(avg(r.rating), 2)::float as rating, count(*) as n from reviews r where r.outlet_id = o.id) rv on true
      where l.kind = $1 and l.active
        and cap.total - coalesce(used.qty, 0) >= $4
        ${where.length ? 'and ' + where.join(' and ') : ''}
      order by ${SORTS[f.sort] ?? SORTS.recommended}
      limit $${params.length - 1} offset $${params.length}`,
    params,
  );

  const hasMore = rows.length > f.limit;
  const page = hasMore ? rows.slice(0, f.limit) : rows;
  const items = [];
  for (const r of page) {
    const priced = await priceListing(pool, { id: r.id, kind: r.kind, base_rate_paise: r.base_rate_paise }, { startDate: f.startDate, endDate: f.endDate, qty: f.qty }).catch((err) => {
      logger.debug({ err, listingId: r.id }, 'search: listing excluded by pricing');
      return null;
    });
    if (!priced) continue; // a minimum-stay rule excludes this listing for the dates asked
    items.push({
      id: r.id,
      kind: r.kind,
      name: r.name,
      outlet: { id: r.outlet_id, name: r.outlet_name, area: r.area, lat: r.lat, lng: r.lng },
      photos: r.photos,
      attrs: r.attrs,
      rating: r.rating,
      reviewCount: r.review_count,
      remaining: r.remaining,
      fromRatePaise: r.base_rate_paise,
      totalPaise: priced.totalPaise,
      days: priced.days,
      depositPaise: r.deposit_paise,
    });
  }
  return { items, nextCursor: hasMore ? encodeOffset(offset + f.limit) : null };
}

/** One listing with its outlet, live availability and an optional price for dates. */
export async function detail(kind, id, { startDate, endDate, qty = 1 } = {}) {
  const row = await q1(
    pool,
    `select l.*, o.name as outlet_name, o.address, o.area, o.lat, o.lng, o.phone, o.rules as outlet_rules, o.photos,
            o.check_in_time, o.check_out_time,
            (select round(avg(r.rating), 2)::float from reviews r where r.outlet_id = o.id) as rating,
            (select count(*)::int from reviews r where r.outlet_id = o.id) as review_count
       from listings l
       join outlets o on o.id = l.outlet_id and o.status = 'active'
       join partners p on p.id = o.partner_id and p.status = 'approved'
      where l.id = $1 and l.kind = $2 and l.active`,
    [id, kind],
  );
  if (!row) throw notFound('Listing');

  const out = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    description: row.description,
    attrs: row.attrs,
    baseRatePaise: row.base_rate_paise,
    depositPaise: row.deposit_paise,
    cancelPolicy: row.cancel_policy,
    outlet: { id: row.outlet_id, name: row.outlet_name, address: row.address, area: row.area, lat: row.lat, lng: row.lng, phone: row.phone, rules: row.outlet_rules, photos: row.photos, checkInTime: row.check_in_time, checkOutTime: row.check_out_time },
    rating: row.rating,
    reviewCount: row.review_count,
  };

  if (startDate && endDate) {
    out.remaining = await remaining(pool, row, startDate, endDate);
    out.price = await priceListing(pool, row, { startDate, endDate, qty }).catch((e) => {
      logger.warn({ err: e, listingId: row.id }, 'listing price unavailable');
      return { error: { code: e.code, message: e.message } };
    });
  }
  out.reviews = await q(pool, `select rating, tags, body, reply, created_at from reviews where outlet_id=$1 order by created_at desc limit 5`, [row.outlet_id]);
  return out;
}
