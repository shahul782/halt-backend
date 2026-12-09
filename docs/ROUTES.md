# Route table

Generated from `src/routes`. Do not edit by hand.

## Tourist

Base path `/v1/t`. Auth: tourist token.

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| POST | `/v1/t/auth/otp` | public | phone login code |
| POST | `/v1/t/auth/verify` | public | exchange code for tokens |
| POST | `/v1/t/auth/register` | public | sign up with email, phone and password |
| POST | `/v1/t/auth/login` | public | email or phone plus password |
| POST | `/v1/t/auth/forgot-password` | public | email a reset link |
| POST | `/v1/t/auth/set-password` | public | new password from a reset or invite link |
| POST | `/v1/t/auth/change-password` | token | change password while signed in |
| POST | `/v1/t/auth/refresh` | public | rotate refresh token |
| POST | `/v1/t/auth/logout` | public | revoke refresh token |
| POST | `/v1/t/quotes` | tourist token |  |
| POST | `/v1/t/holds` | tourist token |  |
| POST | `/v1/t/cart/lines` | tourist token |  |
| GET | `/v1/t/cart` | tourist token |  |
| DELETE | `/v1/t/cart/lines/:id` | tourist token |  |
| DELETE | `/v1/t/cart` | tourist token |  |
| POST | `/v1/t/documents` | tourist token |  |
| GET | `/v1/t/documents` | tourist token |  |
| POST | `/v1/t/bookings` | tourist token | Idempotency-Key |
| POST | `/v1/t/bookings/:id/pay` | tourist token | Idempotency-Key |
| GET | `/v1/t/trips` | tourist token |  |
| GET | `/v1/t/trips/:id` | tourist token |  |
| GET | `/v1/t/bookings/:id` | tourist token |  |
| GET | `/v1/t/trips/:id/invoices` | tourist token |  |
| POST | `/v1/t/trips/:id/bike/handover` | tourist token |  |
| POST | `/v1/t/trips/:id/bike/return` | tourist token |  |
| POST | `/v1/t/trips/:id/extend` | tourist token | Idempotency-Key |
| POST | `/v1/t/trips/:id/cancel-preview` | tourist token |  |
| POST | `/v1/t/trips/:id/cancel` | tourist token | Idempotency-Key |
| POST | `/v1/t/trips/:id/reviews` | tourist token |  |
| GET | `/v1/t/tickets` | tourist token |  |
| POST | `/v1/t/tickets` | tourist token |  |
| GET | `/v1/t/tickets/:id` | tourist token |  |
| POST | `/v1/t/tickets/:id/messages` | tourist token |  |
| GET | `/v1/t/me` | tourist token |  |
| PUT | `/v1/t/me` | tourist token |  |
| GET | `/v1/t/me/travellers` | tourist token |  |
| POST | `/v1/t/me/travellers` | tourist token |  |
| PUT | `/v1/t/me/travellers/:id` | tourist token |  |
| DELETE | `/v1/t/me/travellers/:id` | tourist token |  |
| GET | `/v1/t/me/vehicles` | tourist token |  |
| POST | `/v1/t/me/vehicles` | tourist token |  |
| DELETE | `/v1/t/me/vehicles/:id` | tourist token |  |
| POST | `/v1/t/me/export` | tourist token |  |
| DELETE | `/v1/t/me` | tourist token |  |
| GET | `/v1/t/stays` | public | search rooms |
| GET | `/v1/t/stays/:id` | public | detail with live availability |
| GET | `/v1/t/bikes` | public | search bike models |
| GET | `/v1/t/bikes/:id` | public | detail with live availability |
| GET | `/v1/t/parking` | public | search parking zones |
| GET | `/v1/t/parking/:id` | public | detail with live availability |

## Partner (hotel, bike shop, parking)

Base path `/v1/p`. Auth: partner token.

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| POST | `/v1/p/auth/otp` | public | phone login code |
| POST | `/v1/p/auth/verify` | public | exchange code for tokens |
| POST | `/v1/p/auth/register` | public | sign up with email, phone and password (optional business profile) |
| POST | `/v1/p/auth/login` | public | email or phone plus password |
| POST | `/v1/p/auth/forgot-password` | public | email a reset link |
| POST | `/v1/p/auth/set-password` | public | new password from a reset or invite link |
| POST | `/v1/p/auth/change-password` | token | change password while signed in |
| POST | `/v1/p/auth/refresh` | public | rotate refresh token |
| POST | `/v1/p/auth/logout` | public | revoke refresh token |
| POST | `/v1/p/onboarding` | partner token |  |
| PUT | `/v1/p/onboarding` | partner token | owner only |
| GET | `/v1/p/onboarding/status` | partner token |  |
| POST | `/v1/p/onboarding/documents` | partner token | owner only |
| POST | `/v1/p/onboarding/submit` | partner token | owner only |
| POST | `/v1/p/documents` | partner token |  |
| GET | `/v1/p/me` | partner token |  |
| PUT | `/v1/p/notification-settings` | partner token |  |
| GET | `/v1/p/outlets` | partner token |  |
| POST | `/v1/p/outlets` | partner token | owner or manager |
| GET | `/v1/p/outlets/:id` | partner token |  |
| PUT | `/v1/p/outlets/:id` | partner token | owner or manager |
| POST | `/v1/p/outlets/:id/listings` | partner token | owner or manager |
| PUT | `/v1/p/listings/:id` | partner token | owner or manager |
| GET | `/v1/p/listings/:id/rates` | partner token |  |
| PUT | `/v1/p/listings/:id/rates` | partner token | owner or manager |
| GET | `/v1/p/listings/:id/calendar` | partner token |  |
| POST | `/v1/p/listings/:id/blocks` | partner token | owner or manager |
| DELETE | `/v1/p/listings/:id/blocks/:blockId` | partner token | owner or manager |
| GET | `/v1/p/vehicles` | partner token |  |
| POST | `/v1/p/vehicles` | partner token | owner or manager |
| PUT | `/v1/p/vehicles/:id` | partner token | owner or manager |
| POST | `/v1/p/vehicles/:id/service` | partner token | owner or manager |
| GET | `/v1/p/fleet/live` | partner token |  |
| GET | `/v1/p/handovers` | partner token |  |
| POST | `/v1/p/handovers/:lineId/assign` | partner token |  |
| POST | `/v1/p/handovers/:lineId/condition` | partner token |  |
| POST | `/v1/p/returns/:lineId/condition` | partner token |  |
| POST | `/v1/p/returns/:lineId/claim` | partner token | owner or manager |
| GET | `/v1/p/front-desk` | partner token |  |
| POST | `/v1/p/stays/:lineId/check-in` | partner token |  |
| POST | `/v1/p/stays/:lineId/check-out` | partner token |  |
| POST | `/v1/p/stays/:lineId/no-show` | partner token |  |
| GET | `/v1/p/stays/:lineId/form-c` | partner token | owner or manager |
| GET | `/v1/p/lots/occupancy` | partner token |  |
| POST | `/v1/p/passes/scan` | partner token |  |
| POST | `/v1/p/sessions/:id/overstay` | partner token | owner or manager |
| GET | `/v1/p/bookings` | partner token |  |
| GET | `/v1/p/reviews` | partner token |  |
| POST | `/v1/p/reviews/:id/reply` | partner token | owner or manager |
| GET | `/v1/p/staff` | partner token | owner or manager |
| POST | `/v1/p/staff` | partner token | owner only |
| PUT | `/v1/p/staff/:id` | partner token | owner only |
| DELETE | `/v1/p/staff/:id` | partner token | owner only |
| GET | `/v1/p/payouts` | partner token | owner or manager, approved business |
| GET | `/v1/p/payouts/:id` | partner token | owner or manager |
| GET | `/v1/p/statements/:id` | partner token | owner or manager |

## Ops and admin

Base path `/v1/ops`. Auth: ops token.

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| POST | `/v1/ops/auth/otp` | public | email login code |
| POST | `/v1/ops/auth/verify` | public | exchange code for tokens |
| POST | `/v1/ops/auth/login` | public | email or phone plus password |
| POST | `/v1/ops/auth/forgot-password` | public | email a reset link |
| POST | `/v1/ops/auth/set-password` | public | new password from a reset or invite link |
| POST | `/v1/ops/auth/change-password` | token | change password while signed in |
| POST | `/v1/ops/auth/refresh` | public | rotate refresh token |
| POST | `/v1/ops/auth/logout` | public | revoke refresh token |
| GET | `/v1/ops/overview` | ops token |  |
| GET | `/v1/ops/alerts` | ops token |  |
| GET | `/v1/ops/search` | ops token |  |
| GET | `/v1/ops/onboarding/queue` | ops token | role: onboarding |
| POST | `/v1/ops/onboarding/:id/approve` | ops token | role: onboarding |
| POST | `/v1/ops/onboarding/:id/reject` | ops token | role: onboarding |
| GET | `/v1/ops/partners` | ops token | role: support, onboarding |
| PUT | `/v1/ops/partners/:id/status` | ops token | role: support |
| GET | `/v1/ops/documents/pending` | ops token | role: support, onboarding |
| POST | `/v1/ops/documents/:id/verify` | ops token | role: support, onboarding |
| POST | `/v1/ops/documents/:id/reject` | ops token | role: support, onboarding |
| GET | `/v1/ops/bookings/:id` | ops token | role: support, finance |
| POST | `/v1/ops/bookings/:id/override` | ops token | role: support |
| GET | `/v1/ops/disputes` | ops token | role: support, finance |
| POST | `/v1/ops/disputes/:id/decide` | ops token | role: support |
| POST | `/v1/ops/refunds` | ops token | role: support, finance |
| GET | `/v1/ops/tickets` | ops token | role: support |
| GET | `/v1/ops/tickets/:id` | ops token | role: support |
| PUT | `/v1/ops/tickets/:id` | ops token | role: support |
| POST | `/v1/ops/tickets/:id/messages` | ops token | role: support |
| GET | `/v1/ops/pricing/rules` | ops token | role: finance |
| POST | `/v1/ops/pricing/rules` | ops token | role: admin |
| PUT | `/v1/ops/pricing/rules/:id` | ops token | role: admin |
| GET | `/v1/ops/ledger` | ops token | role: finance |
| GET | `/v1/ops/ledger/balances` | ops token | role: finance |
| GET | `/v1/ops/ledger/:txnId` | ops token | role: finance |
| GET | `/v1/ops/payouts` | ops token | role: finance |
| POST | `/v1/ops/payouts/generate` | ops token | role: finance |
| POST | `/v1/ops/payouts/:id/release` | ops token | role: finance |
| POST | `/v1/ops/payouts/:id/hold` | ops token | role: finance |
| GET | `/v1/ops/exports/bookings` | ops token | role: finance |
| GET | `/v1/ops/fleet/violations` | ops token | role: support |
| POST | `/v1/ops/fleet/:id/immobilise` | ops token | role: support |
| GET | `/v1/ops/approvals` | ops token | role: admin |
| POST | `/v1/ops/approvals/:id/:decision` | ops token | role: admin |
| GET | `/v1/ops/users` | ops token | role: admin |
| POST | `/v1/ops/users` | ops token | role: admin |
| PUT | `/v1/ops/users/:id` | ops token | role: admin |
| GET | `/v1/ops/audit` | ops token | role: admin |

## Webhooks

Base path `/v1/hooks`. Auth: provider signature.

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| POST | `/v1/hooks/razorpay` | provider signature |  |
| POST | `/v1/hooks/telematics` | provider signature |  |
| POST | `/v1/hooks/whatsapp` | provider signature |  |
| POST | `/v1/hooks/dev/capture` | provider signature |  |

