-- Default platform pricing. Ops can change these later; every change is audited.
insert into pricing_rules (kind, listing_kind, value_bps) values
  ('commission', 'room', 1200),
  ('commission', 'bike', 1500),
  ('commission', 'parking', 1000);

-- Trip bundle saving: stay + bike + parking in one booking saves Rs 200.
insert into pricing_rules (kind, value_paise) values ('bundle', 20000);
