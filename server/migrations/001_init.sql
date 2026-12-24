create table projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  api_key_hash text not null unique,
  created_at timestamptz not null default now()
);

create table endpoints (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  url text not null,
  description text not null default '',
  event_types text[] not null default '{}',
  secret_enc text not null,
  previous_secret_enc text,
  previous_secret_expires_at timestamptz,
  max_in_flight integer not null default 10 check (max_in_flight between 1 and 100),
  status text not null default 'active' check (status in ('active', 'paused', 'disabled')),
  disabled_reason text,
  consecutive_failures integer not null default 0,
  circuit_trips integer not null default 0,
  circuit_open_until timestamptz,
  last_claimed_at timestamptz,
  created_at timestamptz not null default now()
);
create index endpoints_project on endpoints (project_id, created_at);

create table events (
  id text primary key,
  project_id uuid not null references projects(id) on delete cascade,
  type text not null,
  payload text not null,
  idempotency_key text,
  request_hash text not null,
  created_at timestamptz not null default now()
);
create unique index events_idempotency on events (project_id, idempotency_key) where idempotency_key is not null;
create index events_created on events (created_at);

create table deliveries (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  event_id text not null references events(id) on delete cascade,
  endpoint_id uuid not null references endpoints(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'delivering', 'succeeded', 'dead')),
  attempts integer not null default 0,
  max_attempts integer not null,
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  lease_expires_at timestamptz,
  worker_id text,
  last_status_code integer,
  last_error text,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (event_id, endpoint_id),
  check ((status = 'delivering') = (lease_token is not null))
);
create index deliveries_due on deliveries (endpoint_id, next_attempt_at) where status = 'pending';
create index deliveries_leased on deliveries (endpoint_id, lease_expires_at) where status = 'delivering';
create index deliveries_dead on deliveries (project_id, endpoint_id) where status = 'dead';
create index deliveries_recent on deliveries (project_id, created_at desc, id desc);

create table attempts (
  id bigint generated always as identity primary key,
  project_id uuid not null references projects(id) on delete cascade,
  delivery_id uuid not null references deliveries(id) on delete cascade,
  attempt_no integer not null,
  succeeded boolean not null,
  status_code integer,
  error text,
  response_snippet text,
  duration_ms integer not null,
  worker_id text not null,
  finished_at timestamptz not null default now(),
  unique (delivery_id, attempt_no)
);
create index attempts_recent on attempts (project_id, finished_at);
