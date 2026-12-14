// // import crypto from 'node:crypto';
// // import { env } from '../../config/env.js';
// // import { pool, q1, tx } from '../../core/db.js';
// // import { signAccessToken } from '../../core/auth.js';
// // import { randomToken, safeEqual, sha256 } from '../../core/tokens.js';
// // import { badRequest, conflict, forbidden, tooMany, unauthorized } from '../../core/errors.js';
// // import { sendOtp, sendPasswordLink } from '../../adapters/notifier.js';
// // import { DUMMY_HASH, hashPassword, verifyPassword } from '../../core/password.js';

// // const channelOf = (audience) => (audience === 'ops' ? 'email' : 'sms');

// // /**
// //  * Step 1 of login. Sends a one-time code.
// //  * For ops the account must already exist, but the answer is identical either way
// //  * so the endpoint cannot be used to find out who works at the platform.
// //  */
// // export async function requestOtp({ audience, phone, email }) {
// //   const key = audience === 'ops' ? email : phone;

// //   const recent = await q1(pool, `select count(*)::int as n from otp_codes where audience=$1 and channel_key=$2 and created_at > now() - interval '1 minute'`, [audience, key]);
// //   if (recent.n >= 1) throw tooMany('OTP_TOO_FREQUENT', 'Wait a minute before asking for another code');

// //   if (audience === 'ops') {
// //     const exists = await q1(pool, `select id from users where kind='ops' and email=$1 and status='active'`, [email]);
// //     if (!exists) return { expiresInSeconds: env.OTP_TTL_SECONDS };
// //   }

// //   const code = String(crypto.randomInt(100_000, 1_000_000));
// //   if (process.env.NODE_ENV !== 'production') {
// //   console.log(`[DEV OTP] ${key}: ${code}`);
// // }
// //   await pool.query(
// //     `insert into otp_codes (audience, channel_key, code_hash, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))`,
// //     [audience, key, sha256(`${code}:${key}`), env.OTP_TTL_SECONDS],
// //   );
// //   await sendOtp(channelOf(audience), key, code);
// //   return { expiresInSeconds: env.OTP_TTL_SECONDS, ...(env.OTP_DEV_ECHO ? { devCode: code } : {}) };
// // }

// // export async function issueTokens(db, user, familyId = crypto.randomUUID()) {
// //   const refreshToken = randomToken();
// //   await db.query(
// //     `insert into refresh_tokens (user_id, token_hash, family_id, expires_at) values ($1, $2, $3, now() + make_interval(days => $4))`,
// //     [user.id, sha256(refreshToken), familyId, env.REFRESH_TTL_DAYS],
// //   );
// //   return { accessToken: signAccessToken(user), refreshToken, tokenType: 'Bearer' };
// // }

// // export const publicUser = (u) => ({ id: u.id, kind: u.kind, fullName: u.full_name, phone: u.phone, email: u.email, role: u.role });

// // /**
// //  * Step 2 of login. Checks the code, finds or creates the user, returns tokens.
// //  * Tourists and partners are created on first login. Ops accounts must be created by an admin.
// //  */
// // export async function verifyOtp({ audience, phone, email, code }) {
// //   const key = audience === 'ops' ? email : phone;

// //   return tx(async (c) => {
// //     const otp = await q1(c, `select * from otp_codes where audience=$1 and channel_key=$2 and consumed_at is null and expires_at > now() order by created_at desc limit 1 for update`, [audience, key]);
// //     if (!otp) throw unauthorized('OTP_INVALID', 'That code is not valid or has expired');
// //     if (otp.attempts >= env.OTP_MAX_ATTEMPTS) throw tooMany('OTP_LOCKED', 'Too many wrong codes. Ask for a new one');

// //     if (!safeEqual(sha256(`${code}:${key}`), otp.code_hash)) {
// //       await c.query('update otp_codes set attempts = attempts + 1 where id=$1', [otp.id]);
// //       // Commit the attempt count even though we are about to fail the request.
// //       await c.query('commit');
// //       await c.query('begin');
// //       throw unauthorized('OTP_INVALID', 'That code is not valid or has expired');
// //     }
// //     await c.query('update otp_codes set consumed_at = now() where id=$1', [otp.id]);

// //     let user;
// //     if (audience === 'ops') {
// //       user = await q1(c, `select * from users where kind='ops' and email=$1`, [email]);
// //       if (!user) throw unauthorized('OTP_INVALID', 'That code is not valid or has expired');
// //     } else {
// //       user = await q1(c, `select * from users where kind=$1 and phone=$2`, [audience, phone]);
// //       user ??= await q1(c, `insert into users (kind, phone) values ($1, $2) returning *`, [audience, phone]);
// //     }
// //     if (user.status !== 'active') throw forbidden('ACCOUNT_DISABLED', 'This account is not active');

// //     return { user: publicUser(user), ...(await issueTokens(c, user)) };
// //   });
// // }

// // /**
// //  * Rotates a refresh token. If a token that was already used shows up again, the
// //  * whole login family is revoked, because someone else may hold a copy.
// //  */
// // export async function refresh(refreshToken) {
// //   return tx(async (c) => {
// //     const row = await q1(c, `select * from refresh_tokens where token_hash=$1 for update`, [sha256(refreshToken)]);
// //     if (!row) throw unauthorized('REFRESH_INVALID', 'Sign in again');
// //     if (row.revoked_at) {
// //       await c.query('update refresh_tokens set revoked_at = now() where family_id=$1 and revoked_at is null', [row.family_id]);
// //       await c.query('commit');
// //       await c.query('begin');
// //       throw unauthorized('REFRESH_REUSED', 'Sign in again');
// //     }
// //     if (new Date(row.expires_at) < new Date()) throw unauthorized('REFRESH_EXPIRED', 'Sign in again');

// //     const user = await q1(c, 'select * from users where id=$1', [row.user_id]);
// //     if (!user || user.status !== 'active') throw forbidden('ACCOUNT_DISABLED', 'This account is not active');
// //     await c.query('update refresh_tokens set revoked_at = now() where id=$1', [row.id]);
// //     return issueTokens(c, user, row.family_id);
// //   });
// // }

// // export async function logout(refreshToken) {
// //   await pool.query('update refresh_tokens set revoked_at = now() where token_hash=$1 and revoked_at is null', [sha256(refreshToken)]);
// // }

// // // ───────────────────────── password login ─────────────────────────

// // const TEXT_BAD_LOGIN = 'Wrong email, phone or password';

// // /**
// //  * Creates a one-time set-password link ('reset' or 'invite') and emails it.
// //  * Older unused links of the same kind are cancelled, so only the newest works.
// //  * Returns the link only when OTP_DEV_ECHO is on, so it can be tested without email.
// //  */
// // export async function createPasswordLink(db, user, purpose) {
// //   const token = randomToken();
// //   const ttl = purpose === 'invite' ? `${env.INVITE_TTL_HOURS} hours` : `${env.RESET_TTL_MINUTES} minutes`;
// //   await db.query(`update password_tokens set used_at = now() where user_id=$1 and purpose=$2 and used_at is null`, [user.id, purpose]);
// //   await db.query(
// //     `insert into password_tokens (user_id, purpose, token_hash, expires_at) values ($1, $2, $3, now() + $4::interval)`,
// //     [user.id, purpose, sha256(token), ttl],
// //   );
// //   const link = `${env.FRONTEND_URL}/set-password?token=${token}`;
// //   await sendPasswordLink(user.email, purpose, link);
// //   return env.OTP_DEV_ECHO ? { devLink: link, devToken: token } : {};
// // }

// // /**
// //  * Self sign-up for tourists and partners. Ops accounts are never created here.
// //  * A partner can send `business` to create the hotel, parking or bike shop profile in the same step;
// //  * it still goes through ops approval before it can take bookings.
// //  */
// // export async function register({ audience, fullName, email, phone, password, business }) {
// //   if (audience === 'ops') throw forbidden('NOT_ALLOWED', 'Ops accounts are created by an admin');
// //   const passwordHash = await hashPassword(password);

// //   return tx(async (c) => {
// //     const taken = await q1(c, `select id from users where kind=$1 and (email=$2 or phone=$3)`, [audience, email, phone]);
// //     if (taken) throw conflict('ALREADY_REGISTERED', 'An account with this email or phone already exists. Sign in instead');

// //     const user = await q1(
// //       c,
// //       `insert into users (kind, phone, email, full_name, password_hash) values ($1,$2,$3,$4,$5) returning *`,
// //       [audience, phone, email, fullName, passwordHash],
// //     );

// //     let biz = null;
// //     if (business) {
// //       const p = await q1(c, `insert into partners (kind, business_name, owner_user_id) values ($1,$2,$3) returning id, kind, business_name, status`, [business.kind, business.businessName, user.id]);
// //       await c.query(`insert into partner_staff (partner_id, user_id, role) values ($1,$2,'owner')`, [p.id, user.id]);
// //       biz = { id: p.id, kind: p.kind, businessName: p.business_name, status: p.status };
// //     }
// //     return { user: publicUser(user), ...(biz ? { business: biz } : {}), ...(await issueTokens(c, user)) };
// //   });
// // }

// // /** Email or phone plus password. Locks the account for a while after repeated wrong passwords. */
// // export async function loginWithPassword({ audience, identifier, password }) {
// //   const isEmail = identifier.includes('@');
// //   const key = isEmail ? identifier.toLowerCase() : identifier;
// //   if (audience === 'ops' && !isEmail) throw unauthorized('LOGIN_FAILED', TEXT_BAD_LOGIN);

// //   const user = await q1(pool, `select * from users where kind=$1 and ${isEmail ? 'email' : 'phone'}=$2`, [audience, key]);

// //   if (user?.locked_until && new Date(user.locked_until) > new Date()) {
// //     throw tooMany('ACCOUNT_LOCKED', `Too many wrong passwords. Try again in ${env.LOGIN_LOCK_MINUTES} minutes or reset your password`);
// //   }

// //   // Always run one hash comparison, so a missing account takes as long as a wrong password.
// //   const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
// //   if (!user || !user.password_hash || !ok) {
// //     if (user) {
// //       await pool.query(
// //         `update users set
// //                 locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end,
// //                 failed_logins = case when failed_logins + 1 >= $2 then 0 else failed_logins + 1 end
// //           where id=$1`,
// //         [user.id, env.LOGIN_MAX_FAILURES, env.LOGIN_LOCK_MINUTES],
// //       );
// //     }
// //     throw unauthorized('LOGIN_FAILED', TEXT_BAD_LOGIN);
// //   }
// //   if (user.status !== 'active') throw forbidden('ACCOUNT_DISABLED', 'This account is not active');

// //   await pool.query('update users set failed_logins = 0, locked_until = null where id=$1', [user.id]);
// //   return { user: publicUser(user), ...(await issueTokens(pool, user)) };
// // }

// // /** Sends a reset link. The answer is the same whether or not the email has an account. */
// // export async function forgotPassword({ audience, email }) {
// //   const reply = { ok: true, message: 'If an account exists for this email, a reset link has been sent' };
// //   const user = await q1(pool, `select * from users where kind=$1 and email=$2 and status='active'`, [audience, email]);
// //   if (!user) return reply;
// //   return { ...reply, ...(await createPasswordLink(pool, user, 'reset')) };
// // }

// // /** Used by both reset links and invite links. A link works once and then expires. */
// // export async function setPassword({ audience, token, password }) {
// //   const passwordHash = await hashPassword(password);
// //   return tx(async (c) => {
// //     const row = await q1(
// //       c,
// //       `select t.id, t.user_id, t.used_at, t.expires_at, u.kind, u.status
// //          from password_tokens t join users u on u.id = t.user_id
// //         where t.token_hash=$1 for update of t`,
// //       [sha256(token)],
// //     );
// //     if (!row || row.used_at || new Date(row.expires_at) < new Date() || row.kind !== audience) {
// //       throw badRequest('LINK_INVALID', 'This link is invalid or has expired. Ask for a new one');
// //     }
// //     if (row.status !== 'active') throw forbidden('ACCOUNT_DISABLED', 'This account is not active');

// //     await c.query('update users set password_hash=$2, failed_logins=0, locked_until=null, updated_at=now() where id=$1', [row.user_id, passwordHash]);
// //     await c.query('update password_tokens set used_at = now() where user_id=$1 and used_at is null', [row.user_id]);
// //     // A new password signs out every other device.
// //     await c.query('update refresh_tokens set revoked_at = now() where user_id=$1 and revoked_at is null', [row.user_id]);
// //     return { ok: true, message: 'Password saved. You can sign in now' };
// //   });
// // }

// // /** For a signed-in user. Someone who only used OTP so far has no password, so no current password is needed. */
// // export async function changePassword(userId, { currentPassword, newPassword }) {
// //   const user = await q1(pool, 'select id, password_hash from users where id=$1', [userId]);
// //   if (!user) throw unauthorized();
// //   if (user.password_hash) {
// //     if (!currentPassword || !(await verifyPassword(currentPassword, user.password_hash))) {
// //       throw unauthorized('WRONG_PASSWORD', 'Your current password is not correct');
// //     }
// //   }
// //   await pool.query('update users set password_hash=$2, updated_at=now() where id=$1', [userId, await hashPassword(newPassword)]);
// //   return { ok: true };
// // }




// import crypto from 'node:crypto';
// import { env } from '../../config/env.js';
// import { pool, q1, tx } from '../../core/db.js';
// import { signAccessToken } from '../../core/auth.js';
// import { randomToken, safeEqual, sha256 } from '../../core/tokens.js';
// import {
//   badRequest,
//   conflict,
//   forbidden,
//   tooMany,
//   unauthorized,
// } from '../../core/errors.js';
// import { sendOtp, sendPasswordLink } from '../../adapters/notifier.js';
// import {
//   DUMMY_HASH,
//   hashPassword,
//   verifyPassword,
// } from '../../core/password.js';

// const channelOf = (audience) =>
//   audience === 'ops' ? 'email' : 'sms';

// /**
//  * Step 1 of login. Sends a one-time code.
//  * Ops accounts must already exist and be active.
//  */
// export async function requestOtp({ audience, phone, email }) {
//   const key = audience === 'ops' ? email : phone;

//   // Limit OTP requests to one per minute.
//   const recent = await q1(
//     pool,
//     `SELECT COUNT(*)::int AS n
//      FROM otp_codes
//      WHERE audience = $1
//        AND channel_key = $2
//        AND created_at > NOW() - INTERVAL '1 minute'`,
//     [audience, key],
//   );

//   if (recent.n >= 1) {
//     throw tooMany(
//       'OTP_TOO_FREQUENT',
//       'Wait a minute before asking for another code',
//     );
//   }

//   // Check that the Ops account exists and is active.
//   if (audience === 'ops') {
//     const exists = await q1(
//       pool,
//       `SELECT id
//        FROM users
//        WHERE kind = 'ops'
//          AND email = $1
//          AND status = 'active'`,
//       [email],
//     );

//     if (!exists) {
//       return {
//         expiresInSeconds: env.OTP_TTL_SECONDS,
//       };
//     }
//   }

//   // Generate a six-digit OTP.
//   const code = String(
//     crypto.randomInt(100_000, 1_000_000),
//   );

//   // Development OTP logging and Postman response.
//   if (env.OTP_DEV_ECHO) {
//     console.log('[DEV OTP]', {
//       audience,
//       key,
//       otp: code,
//     });
//   }

//   // Store only the hashed OTP in the database.
//   await pool.query(
//     `INSERT INTO otp_codes
//        (audience, channel_key, code_hash, expires_at)
//      VALUES
//        ($1, $2, $3, NOW() + make_interval(secs => $4))`,
//     [
//       audience,
//       key,
//       sha256(`${code}:${key}`),
//       env.OTP_TTL_SECONDS,
//     ],
//   );

//   // Send through the existing notifier adapter.
//   await sendOtp(channelOf(audience), key, code);

//   return {
//     expiresInSeconds: env.OTP_TTL_SECONDS,
//     ...(env.OTP_DEV_ECHO ? { devCode: code } : {}),
//   };
// }

// /**
//  * Creates access and refresh tokens.
//  */
// export async function issueTokens(
//   db,
//   user,
//   familyId = crypto.randomUUID(),
// ) {
//   const refreshToken = randomToken();

//   await db.query(
//     `INSERT INTO refresh_tokens
//        (user_id, token_hash, family_id, expires_at)
//      VALUES
//        ($1, $2, $3, NOW() + make_interval(days => $4))`,
//     [
//       user.id,
//       sha256(refreshToken),
//       familyId,
//       env.REFRESH_TTL_DAYS,
//     ],
//   );

//   return {
//     accessToken: signAccessToken(user),
//     refreshToken,
//     tokenType: 'Bearer',
//   };
// }

// export const publicUser = (u) => ({
//   id: u.id,
//   kind: u.kind,
//   fullName: u.full_name,
//   phone: u.phone,
//   email: u.email,
//   role: u.role,
// });

// /**
//  * Step 2 of login. Verifies the OTP and returns tokens.
//  */
// export async function verifyOtp({
//   audience,
//   phone,
//   email,
//   code,
// }) {
//   const key = audience === 'ops' ? email : phone;

//   return tx(async (c) => {
//     const otp = await q1(
//       c,
//       `SELECT *
//        FROM otp_codes
//        WHERE audience = $1
//          AND channel_key = $2
//          AND consumed_at IS NULL
//          AND expires_at > NOW()
//        ORDER BY created_at DESC
//        LIMIT 1
//        FOR UPDATE`,
//       [audience, key],
//     );

//     if (!otp) {
//       throw unauthorized(
//         'OTP_INVALID',
//         'That code is not valid or has expired',
//       );
//     }

//     if (otp.attempts >= env.OTP_MAX_ATTEMPTS) {
//       throw tooMany(
//         'OTP_LOCKED',
//         'Too many wrong codes. Ask for a new one',
//       );
//     }

//     if (!safeEqual(sha256(`${code}:${key}`), otp.code_hash)) {
//       await c.query(
//         'UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1',
//         [otp.id],
//       );

//       await c.query('COMMIT');
//       await c.query('BEGIN');

//       throw unauthorized(
//         'OTP_INVALID',
//         'That code is not valid or has expired',
//       );
//     }

//     await c.query(
//       'UPDATE otp_codes SET consumed_at = NOW() WHERE id = $1',
//       [otp.id],
//     );

//     let user;

//     if (audience === 'ops') {
//       user = await q1(
//         c,
//         `SELECT *
//          FROM users
//          WHERE kind = 'ops' AND email = $1`,
//         [email],
//       );

//       if (!user) {
//         throw unauthorized(
//           'OTP_INVALID',
//           'That code is not valid or has expired',
//         );
//       }
//     } else {
//       user = await q1(
//         c,
//         'SELECT * FROM users WHERE kind = $1 AND phone = $2',
//         [audience, phone],
//       );

//       user ??= await q1(
//         c,
//         `INSERT INTO users (kind, phone)
//          VALUES ($1, $2)
//          RETURNING *`,
//         [audience, phone],
//       );
//     }

//     if (user.status !== 'active') {
//       throw forbidden(
//         'ACCOUNT_DISABLED',
//         'This account is not active',
//       );
//     }

//     return {
//       user: publicUser(user),
//       ...(await issueTokens(c, user)),
//     };
//   });
// }

// /**
//  * Refresh token rotation.
//  */
// export async function refresh(refreshToken) {
//   return tx(async (c) => {
//     const row = await q1(
//       c,
//       'SELECT * FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE',
//       [sha256(refreshToken)],
//     );

//     if (!row) {
//       throw unauthorized('REFRESH_INVALID', 'Sign in again');
//     }

//     if (row.revoked_at) {
//       await c.query(
//         `UPDATE refresh_tokens
//          SET revoked_at = NOW()
//          WHERE family_id = $1 AND revoked_at IS NULL`,
//         [row.family_id],
//       );

//       await c.query('COMMIT');
//       await c.query('BEGIN');

//       throw unauthorized('REFRESH_REUSED', 'Sign in again');
//     }

//     if (new Date(row.expires_at) < new Date()) {
//       throw unauthorized('REFRESH_EXPIRED', 'Sign in again');
//     }

//     const user = await q1(
//       c,
//       'SELECT * FROM users WHERE id = $1',
//       [row.user_id],
//     );

//     if (!user || user.status !== 'active') {
//       throw forbidden(
//         'ACCOUNT_DISABLED',
//         'This account is not active',
//       );
//     }

//     await c.query(
//       'UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1',
//       [row.id],
//     );

//     return issueTokens(c, user, row.family_id);
//   });
// }

// export async function logout(refreshToken) {
//   await pool.query(
//     `UPDATE refresh_tokens
//      SET revoked_at = NOW()
//      WHERE token_hash = $1 AND revoked_at IS NULL`,
//     [sha256(refreshToken)],
//   );
// }

// // ───────────────────────── password login ─────────────────────────

// const TEXT_BAD_LOGIN = 'Wrong email, phone or password';

// /**
//  * Creates a one-time set-password link.
//  */
// export async function createPasswordLink(db, user, purpose) {
//   const token = randomToken();

//   const ttl =
//     purpose === 'invite'
//       ? `${env.INVITE_TTL_HOURS} hours`
//       : `${env.RESET_TTL_MINUTES} minutes`;

//   await db.query(
//     `UPDATE password_tokens
//      SET used_at = NOW()
//      WHERE user_id = $1
//        AND purpose = $2
//        AND used_at IS NULL`,
//     [user.id, purpose],
//   );

//   await db.query(
//     `INSERT INTO password_tokens
//        (user_id, purpose, token_hash, expires_at)
//      VALUES
//        ($1, $2, $3, NOW() + $4::interval)`,
//     [user.id, purpose, sha256(token), ttl],
//   );

//   const link = `${env.FRONTEND_URL}/set-password?token=${token}`;

//   await sendPasswordLink(user.email, purpose, link);

//   return env.OTP_DEV_ECHO
//     ? { devLink: link, devToken: token }
//     : {};
// }

// /**
//  * Self-sign-up for tourists and partners.
//  */
// export async function register({
//   audience,
//   fullName,
//   email,
//   phone,
//   password,
//   business,
// }) {
//   if (audience === 'ops') {
//     throw forbidden(
//       'NOT_ALLOWED',
//       'Ops accounts are created by an admin',
//     );
//   }

//   const passwordHash = await hashPassword(password);

//   return tx(async (c) => {
//     const taken = await q1(
//       c,
//       `SELECT id
//        FROM users
//        WHERE kind = $1 AND (email = $2 OR phone = $3)`,
//       [audience, email, phone],
//     );

//     if (taken) {
//       throw conflict(
//         'ALREADY_REGISTERED',
//         'An account with this email or phone already exists. Sign in instead',
//       );
//     }

//     const user = await q1(
//       c,
//       `INSERT INTO users
//          (kind, phone, email, full_name, password_hash)
//        VALUES ($1, $2, $3, $4, $5)
//        RETURNING *`,
//       [audience, phone, email, fullName, passwordHash],
//     );

//     let biz = null;

//     if (business) {
//       const p = await q1(
//         c,
//         `INSERT INTO partners
//            (kind, business_name, owner_user_id)
//          VALUES ($1, $2, $3)
//          RETURNING id, kind, business_name, status`,
//         [business.kind, business.businessName, user.id],
//       );

//       await c.query(
//         `INSERT INTO partner_staff (partner_id, user_id, role)
//          VALUES ($1, $2, 'owner')`,
//         [p.id, user.id],
//       );

//       biz = {
//         id: p.id,
//         kind: p.kind,
//         businessName: p.business_name,
//         status: p.status,
//       };
//     }

//     return {
//       user: publicUser(user),
//       ...(biz ? { business: biz } : {}),
//       ...(await issueTokens(c, user)),
//     };
//   });
// }

// /**
//  * Email or phone plus password login.
//  */
// export async function loginWithPassword({
//   audience,
//   identifier,
//   password,
// }) {
//   const isEmail = identifier.includes('@');
//   const key = isEmail ? identifier.toLowerCase() : identifier;

//   if (audience === 'ops' && !isEmail) {
//     throw unauthorized('LOGIN_FAILED', TEXT_BAD_LOGIN);
//   }

//   const user = await q1(
//     pool,
//     `SELECT *
//      FROM users
//      WHERE kind = $1 AND ${isEmail ? 'email' : 'phone'} = $2`,
//     [audience, key],
//   );

//   if (
//     user?.locked_until &&
//     new Date(user.locked_until) > new Date()
//   ) {
//     throw tooMany(
//       'ACCOUNT_LOCKED',
//       `Too many wrong passwords. Try again in ${env.LOGIN_LOCK_MINUTES} minutes or reset your password`,
//     );
//   }

//   const ok = await verifyPassword(
//     password,
//     user?.password_hash ?? DUMMY_HASH,
//   );

//   if (!user || !user.password_hash || !ok) {
//     if (user) {
//       await pool.query(
//         `UPDATE users SET
//            locked_until = CASE
//              WHEN failed_logins + 1 >= $2
//              THEN NOW() + make_interval(mins => $3)
//              ELSE locked_until
//            END,
//            failed_logins = CASE
//              WHEN failed_logins + 1 >= $2
//              THEN 0
//              ELSE failed_logins + 1
//            END
//          WHERE id = $1`,
//         [
//           user.id,
//           env.LOGIN_MAX_FAILURES,
//           env.LOGIN_LOCK_MINUTES,
//         ],
//       );
//     }

//     throw unauthorized('LOGIN_FAILED', TEXT_BAD_LOGIN);
//   }

//   if (user.status !== 'active') {
//     throw forbidden(
//       'ACCOUNT_DISABLED',
//       'This account is not active',
//     );
//   }

//   await pool.query(
//     `UPDATE users
//      SET failed_logins = 0, locked_until = NULL
//      WHERE id = $1`,
//     [user.id],
//   );

//   return {
//     user: publicUser(user),
//     ...(await issueTokens(pool, user)),
//   };
// }

// /**
//  * Sends a password reset link.
//  */
// export async function forgotPassword({ audience, email }) {
//   const reply = {
//     ok: true,
//     message:
//       'If an account exists for this email, a reset link has been sent',
//   };

//   const user = await q1(
//     pool,
//     `SELECT *
//      FROM users
//      WHERE kind = $1 AND email = $2 AND status = 'active'`,
//     [audience, email],
//   );

//   if (!user) return reply;

//   return {
//     ...reply,
//     ...(await createPasswordLink(pool, user, 'reset')),
//   };
// }

// /**
//  * Saves a new password using a reset or invite token.
//  */
// export async function setPassword({
//   audience,
//   token,
//   password,
// }) {
//   const passwordHash = await hashPassword(password);

//   return tx(async (c) => {
//     const row = await q1(
//       c,
//       `SELECT
//          t.id,
//          t.user_id,
//          t.used_at,
//          t.expires_at,
//          u.kind,
//          u.status
//        FROM password_tokens t
//        JOIN users u ON u.id = t.user_id
//        WHERE t.token_hash = $1
//        FOR UPDATE OF t`,
//       [sha256(token)],
//     );

//     if (
//       !row ||
//       row.used_at ||
//       new Date(row.expires_at) < new Date() ||
//       row.kind !== audience
//     ) {
//       throw badRequest(
//         'LINK_INVALID',
//         'This link is invalid or has expired. Ask for a new one',
//       );
//     }

//     if (row.status !== 'active') {
//       throw forbidden(
//         'ACCOUNT_DISABLED',
//         'This account is not active',
//       );
//     }

//     await c.query(
//       `UPDATE users
//        SET password_hash = $2,
//            failed_logins = 0,
//            locked_until = NULL,
//            updated_at = NOW()
//        WHERE id = $1`,
//       [row.user_id, passwordHash],
//     );

//     await c.query(
//       `UPDATE password_tokens
//        SET used_at = NOW()
//        WHERE user_id = $1 AND used_at IS NULL`,
//       [row.user_id],
//     );

//     await c.query(
//       `UPDATE refresh_tokens
//        SET revoked_at = NOW()
//        WHERE user_id = $1 AND revoked_at IS NULL`,
//       [row.user_id],
//     );

//     return {
//       ok: true,
//       message: 'Password saved. You can sign in now',
//     };
//   });
// }

// /**
//  * Changes the password for a signed-in user.
//  */
// export async function changePassword(
//   userId,
//   { currentPassword, newPassword },
// ) {
//   const user = await q1(
//     pool,
//     'SELECT id, password_hash FROM users WHERE id = $1',
//     [userId],
//   );

//   if (!user) {
//     throw unauthorized();
//   }

//   if (user.password_hash) {
//     if (
//       !currentPassword ||
//       !(await verifyPassword(currentPassword, user.password_hash))
//     ) {
//       throw unauthorized(
//         'WRONG_PASSWORD',
//         'Your current password is not correct',
//       );
//     }
//   }

//   await pool.query(
//     `UPDATE users
//      SET password_hash = $2, updated_at = NOW()
//      WHERE id = $1`,
//     [userId, await hashPassword(newPassword)],
//   );

//   return { ok: true };
// }





export async function requestOtp({ audience, phone, email }) {
  const key =
    audience === "ops"
      ? email?.trim().toLowerCase()
      : phone;

  if (!key) {
    throw badRequest("OTP_INVALID_INPUT", "Email or phone is required");
  }

  // Check one-minute OTP rate limit
  const recent = await q1(
    pool,
    `SELECT COUNT(*)::int AS n
     FROM otp_codes
     WHERE audience = $1
       AND channel_key = $2
       AND created_at > NOW() - INTERVAL '1 minute'`,
    [audience, key]
  );

  if (recent.n >= 1) {
    throw tooMany(
      "OTP_TOO_FREQUENT",
      "Wait a minute before asking for another code"
    );
  }

  // Verify admin account
  if (audience === "ops") {
    const exists = await q1(
      pool,
      `SELECT id
       FROM users
       WHERE kind = 'ops'
         AND LOWER(email) = $1
         AND status = 'active'`,
      [key]
    );

    if (!exists) {
      console.log("[ADMIN OTP] Account not found or inactive");
      return {
        expiresInSeconds: env.OTP_TTL_SECONDS
      };
    }
  }

  // Generate six-digit OTP
  const code = String(
    crypto.randomInt(100000, 1000000)
  );

  // Development/testing only
  if (env.OTP_DEV_ECHO && audience === "ops") {
    console.log("--------------------------------");
    console.log("[ADMIN OTP GENERATED]");
    console.log("Email:", key);
    console.log("OTP:", code);
    console.log("Expires:", env.OTP_TTL_SECONDS, "seconds");
    console.log("--------------------------------");
  }

  // Store hashed OTP
  await pool.query(
    `INSERT INTO otp_codes
      (audience, channel_key, code_hash, expires_at)
     VALUES
      ($1, $2, $3, NOW() + make_interval(secs => $4))`,
    [
      audience,
      key,
      sha256(`${code}:${key}`),
      env.OTP_TTL_SECONDS
    ]
  );

  // Send through notifier
  await sendOtp(channelOf(audience), key, code);

  // Return OTP only when development echo is enabled
  return {
    expiresInSeconds: env.OTP_TTL_SECONDS,
    ...(env.OTP_DEV_ECHO && audience === "ops"
      ? { devCode: code }
      : {})
  };
}


