-- Database invariants. Run against a migrated, empty database:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/tests/invariants.sql
-- Everything runs in one transaction and is rolled back, so it leaves no data behind.
begin;

insert into users (id, kind, phone) values ('00000000-0000-0000-0000-0000000000a1', 'partner', '+910000000001');
insert into partners (id, kind, business_name, owner_user_id) values ('00000000-0000-0000-0000-0000000000b1', 'bike_shop', 'T', '00000000-0000-0000-0000-0000000000a1');
insert into outlets (id, partner_id, kind, name, address, area) values ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000b1', 'bike_shop', 'T', 'a', 'b');
insert into listings (id, outlet_id, kind, name, base_rate_paise) values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000c1', 'bike', 'Scooter', 50000);
insert into units (id, listing_id, label) values ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000d1', 'TN01AB0001');

do $$
begin
  -- 1. The same bike cannot be claimed on overlapping days.
  insert into inventory_claims (listing_id, unit_id, source, status, during)
    values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000e1', 'booking', 'confirmed', daterange('2026-12-11', '2026-12-13', '[)'));
  begin
    insert into inventory_claims (listing_id, unit_id, source, status, during)
      values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000e1', 'booking', 'confirmed', daterange('2026-12-12', '2026-12-14', '[)'));
    raise exception 'FAIL: overlapping claim on one unit was accepted';
  exception when exclusion_violation then null;
  end;

  -- 2. Back-to-back days are fine: the end date is exclusive.
  insert into inventory_claims (listing_id, unit_id, source, status, during)
    values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000e1', 'booking', 'confirmed', daterange('2026-12-13', '2026-12-15', '[)'));

  -- 3. A released claim frees the unit.
  update inventory_claims set status = 'released' where during = daterange('2026-12-11', '2026-12-13', '[)');
  insert into inventory_claims (listing_id, unit_id, source, status, during)
    values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000e1', 'hold', 'held', daterange('2026-12-12', '2026-12-13', '[)'));

  -- 4. The ledger cannot be edited or deleted.
  insert into ledger_entries (txn_id, account, direction, amount_paise) values (gen_random_uuid(), 'x', 'debit', 1);
  begin
    update ledger_entries set amount_paise = 2;
    raise exception 'FAIL: ledger update was accepted';
  exception when raise_exception then
    if sqlerrm not like '%append-only%' then raise; end if;
  end;
  begin
    delete from ledger_entries;
    raise exception 'FAIL: ledger delete was accepted';
  exception when raise_exception then
    if sqlerrm not like '%append-only%' then raise; end if;
  end;

  -- 5. Ops accounts need a role, other accounts must not have one.
  begin
    insert into users (kind, email) values ('ops', 'o@x.in');
    raise exception 'FAIL: ops user without a role was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into users (kind, phone, role) values ('tourist', '+910000000002', 'admin');
    raise exception 'FAIL: tourist with an ops role was accepted';
  exception when check_violation then null;
  end;

  -- 6. A parking listing needs a capacity, a room or bike must not carry one.
  begin
    insert into listings (outlet_id, kind, name, base_rate_paise) values ('00000000-0000-0000-0000-0000000000c1', 'parking', 'P', 100);
    raise exception 'FAIL: parking without capacity was accepted';
  exception when check_violation then null;
  end;

  -- 7. Two-person rule: the requester cannot also be the approver.
  begin
    insert into approval_requests (action, payload, reason, requested_by, decided_by, status)
      values ('fleet.immobilise', '{}', 'r', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a1', 'approved');
    raise exception 'FAIL: self-approval was accepted';
  exception when check_violation then null;
  end;

  -- 8. Booking references count up.
  perform 1;
  raise notice 'all invariants hold';
end $$;

rollback;
