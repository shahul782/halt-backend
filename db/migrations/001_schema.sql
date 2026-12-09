-- Pondicherry Stay, Bike & Parking: core schema (PostgreSQL 15+)
-- Money is integer paise. Calendar bookings are whole days: [start, end).

create extension if not exists pgcrypto;
create extension if not exists btree_gist;

-- ───────────────────────── identity ─────────────────────────
create table users (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('tourist', 'partner', 'ops')),
  phone       text,
  email       text,
  full_name   text,
  role        text check (role in ('support', 'finance', 'onboarding', 'admin')),   -- ops only
  status      text not null default 'active' check (status in ('active', 'suspended', 'deleted')),
  language    text not null default 'en',
  notify      jsonb not null default '{"whatsapp": true, "sms": true, "push": false}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (kind, phone),
  unique (kind, email),
  check (phone is not null or email is not null),
  check ((kind = 'ops') = (role is not null))
);

create table otp_codes (
  id           uuid primary key default gen_random_uuid(),
  audience     text not null,
  channel_key  text not null,                       -- phone or email
  code_hash    text not null,
  attempts     int not null default 0,
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index otp_lookup on otp_codes (audience, channel_key, created_at desc);

create table refresh_tokens (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  token_hash  text not null unique,
  family_id   uuid not null,                        -- all rotations of one login share a family
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index refresh_user on refresh_tokens (user_id);
create index refresh_family on refresh_tokens (family_id);

create table saved_travellers (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  full_name   text not null,
  phone       text,
  is_primary  boolean not null default false,
  created_at  timestamptz not null default now()
);
create unique index one_primary_traveller on saved_travellers (user_id) where is_primary;

create table saved_vehicles (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  plate       text not null,
  label       text,
  created_at  timestamptz not null default now(),
  unique (user_id, plate)
);

-- ───────────────────────── partners ─────────────────────────
create table partners (
  id             uuid primary key default gen_random_uuid(),
  kind           text not null check (kind in ('hotel', 'bike_shop', 'parking')),
  business_name  text not null,
  status         text not null default 'draft' check (status in ('draft', 'pending', 'approved', 'rejected', 'suspended')),
  owner_user_id  uuid not null references users (id),
  gstin          text,
  pan            text,
  bank           jsonb not null default '{}',       -- holder, ifsc, last4 only. Full number lives with the payment provider.
  review_note    text,
  reviewed_by    uuid references users (id),
  reviewed_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table partner_staff (
  partner_id  uuid not null references partners (id) on delete cascade,
  user_id     uuid not null references users (id),
  role        text not null check (role in ('owner', 'manager', 'staff')),
  outlet_ids  uuid[] not null default '{}',         -- empty means every outlet
  removed_at  timestamptz,
  created_at  timestamptz not null default now(),
  primary key (partner_id, user_id)
);
create index staff_user on partner_staff (user_id) where removed_at is null;

create table outlets (
  id              uuid primary key default gen_random_uuid(),
  partner_id      uuid not null references partners (id) on delete cascade,
  kind            text not null check (kind in ('hotel', 'bike_shop', 'parking')),
  name            text not null,
  description     text,
  address         text not null,
  area            text not null,
  lat             double precision,
  lng             double precision,
  phone           text,
  check_in_time   time not null default '12:00',
  check_out_time  time not null default '11:00',
  rules           jsonb not null default '{}',
  photos          jsonb not null default '[]',
  status          text not null default 'active' check (status in ('active', 'paused')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index outlets_partner on outlets (partner_id);
create index outlets_area on outlets (area);

-- A listing is what a tourist books: a room type, a bike model or a parking zone.
create table listings (
  id               uuid primary key default gen_random_uuid(),
  outlet_id        uuid not null references outlets (id) on delete cascade,
  kind             text not null check (kind in ('room', 'bike', 'parking')),
  name             text not null,
  description      text,
  attrs            jsonb not null default '{}',     -- amenities, bed setup, helmet, vehicle type, height limit
  base_rate_paise  int not null check (base_rate_paise >= 0),   -- per day, tax included
  capacity         int check (capacity >= 0),       -- parking pool size. Rooms and bikes count their units.
  max_adults       int,
  deposit_paise    int not null default 0 check (deposit_paise >= 0),
  cancel_policy    jsonb not null default '{}',     -- { freeHoursBefore, lateRefundBps }
  active           boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check ((kind = 'parking') = (capacity is not null))
);
create index listings_outlet on listings (outlet_id);
create index listings_kind on listings (kind) where active;

-- Physical rooms and bikes. Parking has no units, it is a pooled count.
create table units (
  id          uuid primary key default gen_random_uuid(),
  listing_id  uuid not null references listings (id) on delete cascade,
  label       text not null,                        -- room number or plate
  status      text not null default 'active' check (status in ('active', 'blocked', 'service', 'retired')),
  attrs       jsonb not null default '{}',          -- insurance and permit expiry for bikes
  created_at  timestamptz not null default now(),
  unique (listing_id, label)
);

create table rate_rules (
  id          uuid primary key default gen_random_uuid(),
  listing_id  uuid not null references listings (id) on delete cascade,
  kind        text not null check (kind in ('weekday_uplift', 'date_uplift', 'min_stay')),
  weekdays    int[],                                -- 0 = Sunday
  starts_on   date,
  ends_on     date,                                 -- inclusive
  uplift_bps  int check (uplift_bps between -5000 and 20000),
  min_days    int check (min_days >= 1),
  created_at  timestamptz not null default now()
);
create index rate_rules_listing on rate_rules (listing_id);

-- ───────────────────────── inventory ─────────────────────────
-- One row per reservation of capacity: a hold, a confirmed booking, or an owner block.
create table inventory_claims (
  id               uuid primary key default gen_random_uuid(),
  listing_id       uuid not null references listings (id),
  unit_id          uuid references units (id),      -- set when a specific bike or room is assigned
  booking_line_id  uuid,
  user_id          uuid references users (id),
  source           text not null check (source in ('hold', 'booking', 'block')),
  status           text not null check (status in ('held', 'confirmed', 'released', 'expired')),
  qty              int not null default 1 check (qty > 0),
  during           daterange not null,
  hold_expires_at  timestamptz,
  reason           text,
  created_at       timestamptz not null default now(),
  -- Two live claims can never share one unit on overlapping days. The database enforces it.
  constraint no_double_unit exclude using gist (unit_id with =, during with &&)
    where (unit_id is not null and status in ('held', 'confirmed'))
);
create index claims_listing_range on inventory_claims using gist (listing_id, during) where status in ('held', 'confirmed');
create index claims_line on inventory_claims (booking_line_id);
create index claims_expiry on inventory_claims (hold_expires_at) where status = 'held';

-- ───────────────────────── cart and bookings ─────────────────────────
create table carts (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null unique references users (id) on delete cascade,
  created_at  timestamptz not null default now()
);

create table cart_lines (
  id          uuid primary key default gen_random_uuid(),
  cart_id     uuid not null references carts (id) on delete cascade,
  listing_id  uuid not null references listings (id),
  start_date  date not null,
  end_date    date not null,
  qty         int not null default 1,
  claim_id    uuid not null references inventory_claims (id),
  created_at  timestamptz not null default now(),
  unique (cart_id, listing_id)
);

create sequence booking_ref_seq start 1;

create table bookings (
  id               uuid primary key default gen_random_uuid(),
  ref              text not null unique default ('PB-' || lpad(nextval('booking_ref_seq')::text, 4, '0')),
  user_id          uuid not null references users (id),
  status           text not null check (status in ('pending_payment', 'confirmed', 'partially_cancelled', 'cancelled', 'completed', 'expired')),
  adults           int not null default 1,
  start_date       date not null,
  end_date         date not null,
  subtotal_paise   int not null,
  discount_paise   int not null default 0,
  total_paise      int not null,
  lead_traveller   jsonb not null,
  vehicle_number   text,
  payment_due_at   timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  cancelled_at     timestamptz
);
create index bookings_user on bookings (user_id, created_at desc, id desc);
create index bookings_status on bookings (status);

create table booking_lines (
  id              uuid primary key default gen_random_uuid(),
  booking_id      uuid not null references bookings (id) on delete cascade,
  listing_id      uuid not null references listings (id),
  outlet_id       uuid not null references outlets (id),
  kind            text not null check (kind in ('room', 'bike', 'parking')),
  status          text not null check (status in ('held', 'confirmed', 'active', 'completed', 'cancelled', 'no_show')),
  start_date      date not null,
  end_date        date not null,
  qty             int not null default 1,
  price_paise     int not null,                     -- tax included
  tax_paise       int not null,
  commission_paise int not null default 0,
  unit_id         uuid references units (id),       -- bikes are bound at handover
  checked_in_at   timestamptz,
  checked_out_at  timestamptz,
  created_at      timestamptz not null default now()
);
create index lines_booking on booking_lines (booking_id);
create index lines_outlet_dates on booking_lines (outlet_id, start_date, end_date);
create index lines_status on booking_lines (status);

alter table inventory_claims add constraint claims_line_fk foreign key (booking_line_id) references booking_lines (id) on delete set null;

-- ───────────────────────── money ─────────────────────────
create table payments (
  id                   uuid primary key default gen_random_uuid(),
  booking_id           uuid not null references bookings (id),
  purpose              text not null check (purpose in ('booking', 'extend')),
  provider             text not null,
  provider_order_id    text not null unique,
  provider_payment_id  text,
  status               text not null default 'created' check (status in ('created', 'captured', 'failed')),
  amount_paise         int not null,
  method               text,
  meta                 jsonb not null default '{}',
  created_at           timestamptz not null default now(),
  captured_at          timestamptz
);
create index payments_booking on payments (booking_id);

create table deposits (
  id               uuid primary key default gen_random_uuid(),
  booking_line_id  uuid not null unique references booking_lines (id),
  amount_paise     int not null,
  status           text not null default 'pending' check (status in ('pending', 'authorised', 'released', 'captured', 'failed')),
  upi_id           text,
  provider_ref     text,
  captured_paise   int not null default 0,
  release_after    timestamptz,                     -- set when the bike is returned
  released_at      timestamptz,
  created_at       timestamptz not null default now()
);
create index deposits_release on deposits (release_after) where status = 'authorised';

create table refunds (
  id               uuid primary key default gen_random_uuid(),
  booking_id       uuid not null references bookings (id),
  booking_line_id  uuid references booking_lines (id),
  amount_paise     int not null check (amount_paise > 0),
  status           text not null default 'pending' check (status in ('pending', 'processed', 'failed')),
  reason           text not null,
  provider_ref     text,
  created_by       uuid references users (id),
  created_at       timestamptz not null default now()
);

create table ledger_entries (
  id               bigserial primary key,
  txn_id           uuid not null,
  booking_id       uuid,
  booking_line_id  uuid,
  account          text not null,
  direction        text not null check (direction in ('debit', 'credit')),
  amount_paise     bigint not null check (amount_paise > 0),
  memo             text,
  created_at       timestamptz not null default now()
);
create index ledger_txn on ledger_entries (txn_id);
create index ledger_account on ledger_entries (account, created_at);
create index ledger_booking on ledger_entries (booking_id);

create function ledger_is_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'ledger_entries is append-only';
end $$;
create trigger ledger_no_update before update or delete on ledger_entries
  for each row execute function ledger_is_append_only();

create table payouts (
  id                uuid primary key default gen_random_uuid(),
  partner_id        uuid not null references partners (id),
  period_start      date not null,
  period_end        date not null,                  -- inclusive
  gross_paise       bigint not null,
  commission_paise  bigint not null,
  adjustments_paise bigint not null default 0,
  net_paise         bigint not null,
  status            text not null default 'pending' check (status in ('pending', 'held', 'released')),
  held_reason       text,
  released_at       timestamptz,
  released_by       uuid references users (id),
  created_at        timestamptz not null default now(),
  unique (partner_id, period_start, period_end)
);

create table pricing_rules (
  id            uuid primary key default gen_random_uuid(),
  kind          text not null check (kind in ('commission', 'bundle', 'uplift')),
  listing_kind  text check (listing_kind in ('room', 'bike', 'parking')),
  value_bps     int,                                 -- commission and uplift
  value_paise   int,                                 -- bundle saving
  starts_on     date not null default current_date,
  ends_on       date,                                -- inclusive
  active        boolean not null default true,
  created_by    uuid references users (id),
  created_at    timestamptz not null default now()
);

-- ───────────────────────── trip operations ─────────────────────────
create table documents (
  id             uuid primary key default gen_random_uuid(),
  owner_user_id  uuid not null references users (id) on delete cascade,
  partner_id     uuid references partners (id),
  booking_id     uuid references bookings (id),
  kind           text not null check (kind in ('id_proof', 'licence', 'kyc_pan', 'kyc_gst', 'kyc_bank', 'outlet_photo', 'condition_photo', 'claim_evidence')),
  storage_key    text not null,
  status         text not null default 'pending' check (status in ('pending', 'verified', 'rejected')),
  expires_on     date,
  reject_reason  text,
  verified_by    uuid references users (id),
  created_at     timestamptz not null default now()
);
create index documents_owner on documents (owner_user_id, kind);
create index documents_pending on documents (created_at) where status = 'pending';

create table handover_checks (
  id                uuid primary key default gen_random_uuid(),
  booking_line_id   uuid not null references booking_lines (id),
  phase             text not null check (phase in ('handover', 'return')),
  unit_id           uuid references units (id),
  photo_ids         uuid[] not null default '{}',
  odometer_km       int,
  fuel_level        text check (fuel_level in ('empty', 'quarter', 'half', 'three_quarter', 'full')),
  helmet_ok         boolean,
  flagged_areas     text[] not null default '{}',    -- front, back, left, right, set at return
  note              text,
  recorded_by       uuid references users (id),
  recorded_at       timestamptz not null default now(),
  tourist_decision  text check (tourist_decision in ('confirmed', 'disputed')),
  tourist_note      text,
  decided_at        timestamptz,
  unique (booking_line_id, phase)
);

create table damage_claims (
  id               uuid primary key default gen_random_uuid(),
  booking_line_id  uuid not null references booking_lines (id),
  partner_id       uuid not null references partners (id),
  amount_paise     int not null check (amount_paise > 0),
  description      text not null,
  evidence_ids     uuid[] not null default '{}',
  status           text not null default 'open' check (status in ('open', 'upheld', 'rejected')),
  decided_by       uuid references users (id),
  decision_note    text,
  decided_amount   int,
  decided_at       timestamptz,
  created_at       timestamptz not null default now()
);
create index claims_open on damage_claims (status) where status = 'open';

create table parking_sessions (
  id               uuid primary key default gen_random_uuid(),
  booking_line_id  uuid not null references booking_lines (id),
  entered_at       timestamptz not null default now(),
  exited_at        timestamptz,
  overstay_minutes int not null default 0,
  overstay_paise   int not null default 0
);
create unique index one_open_session on parking_sessions (booking_line_id) where exited_at is null;

create table fleet_pings (
  id              bigserial primary key,
  unit_id         uuid not null references units (id),
  lat             double precision not null,
  lng             double precision not null,
  geofence_state  text not null check (geofence_state in ('inside', 'outside')),
  immobilised     boolean not null default false,
  recorded_at     timestamptz not null default now()
);
create index pings_unit_time on fleet_pings (unit_id, recorded_at desc);

-- Two-person approval for risky ops actions (immobilising a bike).
create table approval_requests (
  id            uuid primary key default gen_random_uuid(),
  action        text not null,
  payload       jsonb not null,
  reason        text not null,
  requested_by  uuid not null references users (id),
  decided_by    uuid references users (id),
  status        text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at    timestamptz not null default now(),
  decided_at    timestamptz,
  check (decided_by is null or decided_by <> requested_by)
);

-- ───────────────────────── support and reviews ─────────────────────────
create table tickets (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users (id),
  booking_id   uuid references bookings (id),
  category     text not null check (category in ('bike_breakdown', 'damage', 'stay', 'payment', 'other')),
  subject      text not null,
  status       text not null default 'open' check (status in ('open', 'in_progress', 'answered', 'closed')),
  assigned_to  uuid references users (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index tickets_user on tickets (user_id, created_at desc);
create index tickets_open on tickets (status) where status <> 'closed';

create table ticket_messages (
  id              uuid primary key default gen_random_uuid(),
  ticket_id       uuid not null references tickets (id) on delete cascade,
  author_user_id  uuid not null references users (id),
  author_kind     text not null,
  body            text not null,
  created_at      timestamptz not null default now()
);
create index ticket_messages_ticket on ticket_messages (ticket_id, created_at);

create table reviews (
  id               uuid primary key default gen_random_uuid(),
  booking_line_id  uuid not null unique references booking_lines (id),
  user_id          uuid not null references users (id),
  outlet_id        uuid not null references outlets (id),
  rating           int not null check (rating between 1 and 5),
  tags             text[] not null default '{}',
  body             text,
  reply            text,
  replied_at       timestamptz,
  created_at       timestamptz not null default now()
);
create index reviews_outlet on reviews (outlet_id, created_at desc);

-- ───────────────────────── platform plumbing ─────────────────────────
create table outbox_events (
  id            bigserial primary key,
  topic         text not null,
  aggregate_id  text not null,
  payload       jsonb not null default '{}',
  attempts      int not null default 0,
  next_try_at   timestamptz not null default now(),
  published_at  timestamptz,
  dead          boolean not null default false,
  last_error    text,
  created_at    timestamptz not null default now()
);
create index outbox_due on outbox_events (next_try_at) where published_at is null and not dead;

create table webhook_events (
  id            uuid primary key default gen_random_uuid(),
  provider      text not null,
  event_id      text not null,
  event_type    text not null,
  payload       jsonb not null,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz,
  error         text,
  unique (provider, event_id)
);

create table idempotency_keys (
  key           text not null,
  scope         text not null,
  route         text not null,
  request_hash  text not null,
  status_code   int not null default 0,
  response      jsonb,
  created_at    timestamptz not null default now(),
  primary key (key, scope, route)
);
create index idem_age on idempotency_keys (created_at);

create table audit_log (
  id             bigserial primary key,
  actor_user_id  uuid,
  actor_role     text,
  action         text not null,
  entity         text not null,
  entity_id      text,
  before         jsonb,
  after          jsonb,
  reason         text,
  ip             text,
  created_at     timestamptz not null default now()
);
create index audit_entity on audit_log (entity, entity_id);
create index audit_time on audit_log (created_at desc);
