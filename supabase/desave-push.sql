-- ============================================================
-- DeSave: push reminders for recurring payments
-- Run once: Supabase -> SQL Editor -> New query -> paste everything -> Run.
-- Safe to run again. Needs desave-on-defin.sql to be run first.
-- Then deploy the function: supabase functions deploy desave-push --no-verify-jwt
-- ============================================================

-- 1) Phones that turned on notifications (one row per phone / browser)
create table if not exists push_subscriptions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  endpoint   text not null unique,
  p256dh     text not null,
  auth       text not null,
  lang       text default 'pl',
  created_at timestamptz default now()
);
alter table push_subscriptions enable row level security;
drop policy if exists "own push subscriptions" on push_subscriptions;
create policy "own push subscriptions" on push_subscriptions for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 2) What was already sent, so every payment date is reminded only once
create table if not exists push_log (
  recurring_id uuid not null references recurring(id) on delete cascade,
  due          date not null,
  user_id      uuid not null references auth.users(id) on delete cascade,
  sent_at      timestamptz default now(),
  primary key (recurring_id, due)
);
alter table push_log enable row level security;
drop policy if exists "own push log" on push_log;
create policy "own push log" on push_log for select to authenticated using (user_id = auth.uid());

-- 3) Server keys. No policies: only the function (service role) can read this table.
--    The function creates the push keys itself on its first call.
create table if not exists push_config (
  id            int primary key default 1 check (id = 1),
  vapid_public  text,
  vapid_private text,
  cron_key      text not null default replace(gen_random_uuid()::text, '-', '')
);
alter table push_config enable row level security;
insert into push_config (id) values (1) on conflict (id) do nothing;

-- 4) Run the reminder check every day at 08:00 UTC (09:00 in Warsaw in winter, 10:00 in summer)
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule(jobid) from cron.job where jobname = 'desave-push';
select cron.schedule('desave-push', '0 8 * * *', $job$
  select net.http_post(
    url     := 'https://kaiishbdzmpeojnverve.supabase.co/functions/v1/desave-push?key=' || (select cron_key from public.push_config where id = 1),
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body    := '{}'::jsonb
  );
$job$);
