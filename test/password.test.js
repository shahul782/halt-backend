import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword } from '../src/core/password.js';
import { password } from '../src/core/schemas.js';

test('hash verifies only the right password', async () => {
  const h = await hashPassword('Test1234');
  assert.ok(h.startsWith('scrypt$'));
  assert.equal(await verifyPassword('Test1234', h), true);
  assert.equal(await verifyPassword('test1234', h), false);
});

test('same password gives a different hash each time (random salt)', async () => {
  assert.notEqual(await hashPassword('Test1234'), await hashPassword('Test1234'));
});

test('a broken stored hash returns false instead of throwing', async () => {
  assert.equal(await verifyPassword('x', 'garbage'), false);
  assert.equal(await verifyPassword('x', null), false);
});

test('password rules: 8+ chars with a letter and a number', () => {
  assert.equal(password.safeParse('Test1234').success, true);
  assert.equal(password.safeParse('short1').success, false);
  assert.equal(password.safeParse('onlyletters').success, false);
  assert.equal(password.safeParse('12345678').success, false);
});
