-- Trading Desk feed: run once in the Supabase project the Trading Desk page reads (hypertrade's).
-- perp_radar_runs: one row per scan, written by the GitHub Action with the service role key.
-- perp_radar_settings: one row (id 1) the page writes; the executor reads it at the start of each run.
-- RLS is on with no policies, so the anon and authenticated keys can't read or write either table; only the service
-- role (the Action) and the SQL editor / Supabase connector (the page) can.

create table if not exists public.perp_radar_runs (
  id bigint generated always as identity primary key,
  generated_at timestamptz not null,
  mode text,
  report jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists perp_radar_runs_generated_at_idx on public.perp_radar_runs (generated_at desc);
alter table public.perp_radar_runs enable row level security;

create table if not exists public.perp_radar_settings (
  id int primary key check (id = 1),
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.perp_radar_settings enable row level security;

-- Keep two weeks of runs (about 56 rows).
create or replace function public.perp_radar_runs_prune() returns trigger language plpgsql as $$
begin
  delete from public.perp_radar_runs where generated_at < now() - interval '14 days';
  return null;
end $$;
drop trigger if exists perp_radar_runs_prune on public.perp_radar_runs;
create trigger perp_radar_runs_prune after insert on public.perp_radar_runs
  for each statement execute function public.perp_radar_runs_prune();
