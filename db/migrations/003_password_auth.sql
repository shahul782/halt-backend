-- Password login next to the existing OTP login.
-- OTP users keep working: password_hash stays null until they set one.

alter table users add column password_hash text;
alter table users add column failed_logins int not null default 0;
alter table users add column locked_until timestamptz;

-- One table for both "forgot password" links and "you were invited" links.
-- Only the SHA-256 of the token is stored.
create table password_tokens (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  purpose     text not null check (purpose in ('reset', 'invite')),
  token_hash  text not null unique,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index password_tokens_user on password_tokens (user_id) where used_at is null;
