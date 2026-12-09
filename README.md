# Pondicherry Stay, Bike & Parking — API

Node.js 22 + Express 5 + PostgreSQL 16. One modular monolith serving three audiences:

| Surface | Prefix | Users | Login |
|---|---|---|---|
| Tourist | `/v1/t` | travellers | phone OTP |
| Partner | `/v1/p` | hotel, bike-shop, parking owners and their staff | phone OTP |
| Ops | `/v1/ops` | admin, support, finance | email OTP |
| Webhooks | `/v1/hooks` | Razorpay, telematics, WhatsApp | HMAC signature |

The full route list is in [`docs/ROUTES.md`](docs/ROUTES.md) (regenerate with `npm run routes`).

## Quick start

```bash
cp .env.example .env          # set the three secrets: openssl rand -hex 32
npm install
createdb pondicherry          # or use docker compose up db
npm run migrate
npm run create-admin          # first admin: ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME in the environment
npm run dev                   # API on :3000
npm run worker                # background jobs, run in a second terminal
npm test                      # unit tests, no database needed
```

Or everything in containers: `docker compose up --build`.

Health: `GET /healthz` (process) and `GET /readyz` (database).

## Layout

```
db/migrations/     001_schema.sql, 002_defaults.sql (35 tables)
db/tests/          invariants.sql: constraint checks, run with psql
scripts/           migrate.js, list-routes.js
src/config/        zod-validated env
src/core/          db, auth, tenancy, idempotency, ledger, outbox, audit, errors
src/adapters/      payments (dev / Razorpay), notifier, storage
src/modules/       one folder per domain: auth, pricing, inventory, search, cart,
                   booking, payments, handover, stays, parking, support,
                   partner, fleet, ops, documents, profile
src/routes/        thin HTTP layer: tourist, partner, ops, hooks, auth
src/workers/       hold expiry, unpaid expiry, outbox, refunds, deposit release, cleanup
test/              node:test unit tests (pricing, ledger, core)
```

Routes only validate input (zod) and call a module service. SQL lives in the services.

## Key design points

- **Auth**: OTP login, short-lived JWT access token with an audience claim per surface, rotating refresh tokens with reuse detection (a replayed token revokes the whole family).
- **Partners**: staff roles `owner / manager / staff`; every query is scoped to the partner's outlets. Multi-partner users choose with `X-Partner-Id`.
- **Ops**: roles gate actions (refund caps per role); risky actions such as immobilising a bike need a second person's approval; everything is written to `audit_log`.
- **Idempotency**: send `Idempotency-Key` on every POST that moves money or inventory. Replays return the stored response; the same key with a different body gives 422.
- **Inventory**: holds and bookings are rows in `inventory_claims` with a date range. Rooms and parking are counted against capacity under a row lock; bikes are bound to a physical unit at handover, guarded by a Postgres exclusion constraint so one bike can never be double-booked.
- **Pricing**: a pure pipeline (minimum stay → base rate → owner rules → platform uplift), then bundle discount, inclusive GST and commission in basis points. Tested in `test/pricing.test.js`.
- **Booking flow**: cart holds → checkout (`pending_payment`) → gateway order → webhook capture confirms the booking, posts ledger entries and authorises the deposit.
- **Money**: amounts are integer paise. The ledger is double-entry and append-only (a trigger rejects UPDATE and DELETE).
- **Events**: a transactional outbox is dispatched by the worker with backoff and a dead-letter state.
- **Pagination**: cursor-based on lists (`?limit=&cursor=`).
- **Errors**: `{ "error": { "code", "message", "details?" } }` with stable codes.

## Example

```bash
curl -s localhost:3000/v1/t/auth/otp/request -H 'content-type: application/json' \
  -d '{"phone":"+919876543210"}'
# with OTP_DEV_ECHO=true the response includes "devCode"; use it as "code" below
curl -s localhost:3000/v1/t/auth/otp/verify -H 'content-type: application/json' \
  -d '{"phone":"+919876543210","code":"<devCode>"}'
curl -s 'localhost:3000/v1/t/search/stays?from=2026-12-11&to=2026-12-13&guests=2' \
  -H "authorization: Bearer $TOKEN"
```

Check `docs/ROUTES.md` for exact paths and `.env.example` for every setting.

## Testing status

- Unit tests (`npm test`): 23 passing for pricing, ledger and core helpers.
- `db/tests/invariants.sql` and all the SQL were run against a real Postgres 16: exclusion constraint, append-only ledger, role and capacity checks, self-approval block.
- The Express layer (routes, middleware, zod schemas) was **not** executed end to end when this was generated, because packages could not be installed in the build environment. Run `npm install && npm run migrate && npm run dev` and expect to fix small wiring errors on first boot.

## Development stubs (replace before production)

- **Payments**: dev gateway unless `RAZORPAY_KEY_ID/SECRET` are set. `POST /v1/hooks/dev/capture` simulates a captured payment outside production.
- **UPI deposit** hold, capture and release are recorded but not sent to a bank.
- **Notifier**: logs messages only; connect WhatsApp/SMS/email.
- **Storage**: issues HMAC-signed upload URLs but has no bucket behind them.
- **Telematics**: the immobilise call is a stub.
