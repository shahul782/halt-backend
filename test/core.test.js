import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, daysBetween, eachDay, todayIST, weekday } from '../src/core/dates.js';
import { decodeKeyset, decodeOffset, encodeKeyset, encodeOffset, keysetPage } from '../src/core/pagination.js';
import { makePassToken, readPassToken, safeEqual, sha256 } from '../src/core/tokens.js';
import { AppError, conflict } from '../src/core/app-error.js';

test('date helpers treat the end date as exclusive', () => {
  assert.equal(daysBetween('2026-12-11', '2026-12-13'), 2);
  assert.deepEqual(eachDay('2026-12-30', '2027-01-02'), ['2026-12-30', '2026-12-31', '2027-01-01']);
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(weekday('2026-12-11'), 5); // Friday
});

test('todayIST rolls over at Indian midnight, not UTC midnight', () => {
  assert.equal(todayIST(new Date('2026-12-11T19:00:00Z')), '2026-12-12'); // 00:30 IST next day
  assert.equal(todayIST(new Date('2026-12-11T17:00:00Z')), '2026-12-11'); // 22:30 IST
});

test('keyset cursor round-trips and rejects garbage', () => {
  const row = { created_at: new Date('2026-11-01T10:00:00Z'), id: '11111111-1111-1111-1111-111111111111' };
  assert.deepEqual(decodeKeyset(encodeKeyset(row)), { t: '2026-11-01T10:00:00.000Z', i: row.id });
  assert.deepEqual(decodeKeyset('not-a-cursor'), { t: null, i: null });
  assert.deepEqual(decodeKeyset(undefined), { t: null, i: null });
});

test('keysetPage returns a cursor only when there is another page', () => {
  const rows = [1, 2, 3].map((n) => ({ id: `id${n}`, created_at: `2026-11-0${n}T00:00:00Z` }));
  const full = keysetPage(rows, 2);
  assert.equal(full.items.length, 2);
  assert.ok(full.nextCursor);
  assert.equal(keysetPage(rows.slice(0, 2), 2).nextCursor, null);
});

test('offset cursor ignores bad input', () => {
  assert.equal(decodeOffset(encodeOffset(40)), 40);
  assert.equal(decodeOffset('zzz'), 0);
  assert.equal(decodeOffset(encodeOffset(-5)), 0);
});

test('pass tokens are bound to the line and cannot be forged', () => {
  const t = makePassToken('secret-secret-secret', 'line-1');
  assert.equal(readPassToken('secret-secret-secret', t), 'line-1');
  assert.equal(readPassToken('other-secret-secret', t), null);
  assert.equal(readPassToken('secret-secret-secret', t.replace('line-1', 'line-2')), null);
  assert.equal(readPassToken('secret-secret-secret', 'junk'), null);
});

test('safeEqual and sha256', () => {
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('abc', 'abcd'));
  assert.equal(sha256('a').length, 64);
});

test('AppError carries a status and a stable code', () => {
  const e = conflict('UNIT_UNAVAILABLE', 'gone', { details: { remaining: 0 } });
  assert.ok(e instanceof AppError);
  assert.equal(e.status, 409);
  assert.equal(e.code, 'UNIT_UNAVAILABLE');
  assert.deepEqual(e.extra.details, { remaining: 0 });
});
