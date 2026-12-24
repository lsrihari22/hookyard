alter table endpoints add column deleted_at timestamptz;
create index endpoints_deleted on endpoints (deleted_at) where deleted_at is not null;
