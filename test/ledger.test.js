import test from 'node:test';
import assert from 'node:assert/strict';
import { account, assertBalanced, post } from '../src/core/ledger.js';

test('a balanced posting passes and returns the total', () => {
  const total = assertBalanced([
    { account: account.gateway, direction: 'debit', amount: 590_000 },
    { account: account.promo, direction: 'debit', amount: 20_000 },
    { account: account.partner('p1'), direction: 'credit', amount: 522_400 },
    { account: account.revenue, direction: 'credit', amount: 87_600 },
  ]);
  assert.equal(total, 610_000);
});

test('an unbalanced posting is refused', () => {
  assert.throws(() => assertBalanced([{ account: 'a', direction: 'debit', amount: 100 }, { account: 'b', direction: 'credit', amount: 99 }]), /out of balance/);
});

test('amounts must be positive whole paise', () => {
  assert.throws(() => assertBalanced([{ account: 'a', direction: 'debit', amount: 10.5 }]));
  assert.throws(() => assertBalanced([{ account: 'a', direction: 'debit', amount: -1 }]));
});

test('post() writes one multi-row insert and drops zero entries', async () => {
  const calls = [];
  const db = { query: async (sql, params) => calls.push({ sql, params }) };
  const id = await post(db, {
    bookingId: 'b1',
    memo: 'test',
    entries: [
      { account: account.gateway, direction: 'debit', amount: 100 },
      { account: account.promo, direction: 'debit', amount: 0 },
      { account: account.revenue, direction: 'credit', amount: 100 },
    ],
  });
  assert.ok(id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.length, 4 + 2 * 3);
  assert.match(calls[0].sql, /values \(\$1, \$2, \$3, \$4, \$5, \$6, \$7\), \(\$1, \$2, \$3, \$4, \$8, \$9, \$10\)/);
});

test('post() does nothing when every entry is zero', async () => {
  const db = { query: async () => assert.fail('should not write') };
  assert.equal(await post(db, { memo: 'x', entries: [{ account: 'a', direction: 'debit', amount: 0 }] }), null);
});
