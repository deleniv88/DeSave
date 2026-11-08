-- ============================================================
-- DeSave: Inbox (operations to review), merchant memory, Apple Pay link
-- Run once: Supabase -> SQL Editor -> New query -> paste everything -> Run.
-- Safe to run again. Needs desave-on-defin.sql to be run first.
-- ============================================================

-- 1) Operations that came in automatically (Apple Pay, receipts) wait for review.
--    status = 'pending' is NOT counted in totals until confirmed (status = 'ok').
alter table transactions add column if not exists status   text default 'ok';
alter table transactions add column if not exists merchant text;   -- normalised shop name, e.g. "orlen"
alter table transactions add column if not exists ai_conf  real;   -- how sure the category guess is, 0..1
update transactions set status = 'ok' where status is null;

-- 2) Merchant memory: "orlen" -> category. Filled when you confirm or correct a category.
create table if not exists merchant_rules (
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  merchant_key text not null,
  category_id  uuid not null references categories(id) on delete cascade,
  hits         int  default 1,
  updated_at   timestamptz default now(),
  primary key (user_id, merchant_key)
);
alter table merchant_rules enable row level security;
drop policy if exists "own merchant rules" on merchant_rules;
create policy "own merchant rules" on merchant_rules for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 3) Personal secret link for the iOS Shortcut (Apple Pay -> DeSave).
create table if not exists ingest_tokens (
  user_id    uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  token      text not null unique,
  created_at timestamptz default now()
);
alter table ingest_tokens enable row level security;
drop policy if exists "own ingest token" on ingest_tokens;
create policy "own ingest token" on ingest_tokens for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create index if not exists idx_tx_status on transactions(user_id, status);
