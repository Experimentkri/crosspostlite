-- Run once in Supabase > SQL Editor. Stores jobs + encrypted account tokens
-- so they survive Render free spin-down / redeploys.
create table if not exists public.app_state (
  id int primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.app_state enable row level security;
-- No public policies: only the service_role key (server-side) can read/write.
insert into public.app_state (id, data) values (1, '{"accounts":{},"jobs":[]}'::jsonb)
on conflict (id) do nothing;
