// Creates the first admin (or resets that admin's password). Run once after `npm run migrate`:
//   ADMIN_EMAIL=you@company.com ADMIN_PASSWORD='Strong#Pass1' ADMIN_NAME='Your Name' npm run create-admin
import { closePool, q1 } from '../src/core/db.js';
import { pool } from '../src/core/db.js';
import { hashPassword } from '../src/core/password.js';
import { email as emailSchema, password as passwordSchema } from '../src/core/schemas.js';

try {
  const email = emailSchema.parse(process.env.ADMIN_EMAIL);
  const password = passwordSchema.parse(process.env.ADMIN_PASSWORD);
  const name = process.env.ADMIN_NAME || 'Admin';
  const hash = await hashPassword(password);

  const row = await q1(
    pool,
    `insert into users (kind, email, full_name, role, password_hash) values ('ops', $1, $2, 'admin', $3)
     on conflict (kind, email) do update set password_hash = excluded.password_hash, role = 'admin', status = 'active', failed_logins = 0, locked_until = null
     returning id, email, role`,
    [email, name, hash],
  );
  console.log('Admin ready:', row.email, `(${row.role})`);
} catch (err) {
  console.error(err.issues ? err.issues.map((i) => i.message).join(', ') : err.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
