-- ============================================================
-- DeSave on the DeFin database (Supabase project kaiishbdzmpeojnverve)
-- Run once: Supabase -> SQL Editor -> New query -> paste everything -> Run.
-- Safe to run again (it skips what already exists).
-- Adds only new columns and tables: the existing DeFin data and the
-- Telegram bot keep working as they are.
-- ============================================================

-- 1) Transactions: link to a recurring payment, who paid, client
alter table transactions add column if not exists recurring_id uuid;
alter table transactions add column if not exists payer  text default 'me' check (payer in ('me','partner'));
alter table transactions add column if not exists client text default '';
alter table transactions add column if not exists memo   text default '';   -- extra note from the phone app

-- 2) Categories: explicit ZUS/PIT flag (DeFin currently guesses it from the name)
alter table categories add column if not exists is_tax boolean default false;
alter table categories add column if not exists mkey text;   -- DeSave preset key (food, transport…) for categories made by the phone app
update categories set is_tax = true
 where lower(name) similar to '%(zus|зус|pit|піт|подат)%';

-- 3) Recurring payments and subscriptions (DeSave "Płatności")
create table if not exists recurring (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name         text not null,
  amount       numeric(12,2) not null,
  currency     text default 'PLN',
  cycle        text not null default 'm' check (cycle in ('m','y')),   -- monthly / yearly
  day          int  not null default 10 check (day between 1 and 31),
  month        int  check (month between 0 and 11),                    -- only for yearly
  kind         text not null default 'bill' check (kind in ('bill','sub')), -- bill = Wydatki, sub = Subskrypcje
  category_id  uuid references categories(id) on delete set null,
  payer        text default 'me' check (payer in ('me','partner','both')),
  is_variable  boolean default false,     -- e.g. electricity: amount changes every month
  unused       boolean default false,     -- "Nie używam" -> savings
  price_hist   jsonb default '[]'::jsonb, -- [{ "to":"2026-03-09", "a":60 }] = old price valid before "to"
  note         text default '',
  active       boolean default true,
  auto_paid    boolean default false,   -- imported DeFin fixed cost: counted as paid every month (like DeFin does)
  start_date   date,                    -- first month the payment counts from
  created_at   timestamptz default now()
);
alter table recurring add column if not exists auto_paid boolean default false;
alter table recurring add column if not exists start_date date;
-- fields used by the phone app
alter table recurring add column if not exists next_date    date;            -- next due date (phone "Opłacone" moves it forward)
alter table recurring add column if not exists every_months int default 1;   -- every 1, 2, 3, 6 months (yearly = cycle 'y')
alter table recurring add column if not exists remind       int default 2;   -- reminder, days before
alter table recurring add column if not exists trial        boolean default false;
alter table recurring add column if not exists mkey         text;            -- DeSave preset (netflix, rent…) for the icon
alter table recurring add column if not exists asked_for    date;            -- last "Korzystasz?" answer
create index if not exists idx_rec_user on recurring(user_id);

alter table transactions
  drop constraint if exists transactions_recurring_fk,
  add  constraint transactions_recurring_fk foreign key (recurring_id) references recurring(id) on delete set null;

-- 4) DeSave settings per user (language, partner, "Korzystasz?" answers)
create table if not exists user_settings (
  user_id      uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  lang         text default 'pl' check (lang in ('pl','uk','en')),
  partner_name text,
  usage_answers jsonb default '{}'::jsonb,  -- { "<recurring_id>:<date>": "yes" | "no" }
  updated_at   timestamptz default now()
);

-- 5) RLS: everyone sees only their own rows (same as categories/transactions in DeFin)
alter table recurring     enable row level security;
alter table user_settings enable row level security;
drop policy if exists "own recurring" on recurring;
create policy "own recurring" on recurring for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "own settings" on user_settings;
create policy "own settings" on user_settings for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 6) Turn DeFin's fixed categories into recurring payments (one-time).
--    Every fixed category with a monthly amount (and no subcategories) becomes a
--    monthly payment, counted as paid every month from the user's first operation,
--    exactly like DeFin counts it. Streaming, cloud, LuxMed, gym -> subscription.
insert into recurring (user_id, name, amount, kind, category_id, day, auto_paid, start_date)
select c.user_id,
       case when p.id is null then c.name else p.name || ' · ' || c.name end,
       c.monthly_amount,
       case when (c.name || ' ' || coalesce(p.name,'')) ~* '(netflix|spotify|icloud|youtube|disney|hbo|max|apple|google one|chatgpt|claude|figma|adobe|canva|notion|luxmed|medicover|enel|siłown|silown|gym|multisport|tidal|player|canal|prime|підписк|subskryp)'
            then 'sub' else 'bill' end,
       c.id,
       coalesce((select extract(day from max(t.occurred_at))::int from transactions t
                  where t.category_id = c.id and coalesce(t.source,'') <> 'adjust'), 10),
       true,
       coalesce((select date_trunc('month', min(t.occurred_at))::date from transactions t where t.user_id = c.user_id), date_trunc('month', now())::date)
  from categories c
  left join categories p on p.id = c.parent_id
 where c.type = 'expense' and c.is_fixed and c.monthly_amount > 0
   and not exists (select 1 from categories k where k.parent_id = c.id)
   and not exists (select 1 from recurring r where r.category_id = c.id);

-- 7) Optional: mark incomes of your partner (DeFin found them by name).
--    Replace NAME with the name used in DeFin categories, clients or notes, then run.
-- update transactions t set payer = 'partner'
--  from categories c
--  where t.category_id = c.id and t.type = 'income'
--    and (c.name ilike '%NAME%' or t.client ilike '%NAME%' or t.note ilike '%NAME%');
-- insert into user_settings (user_id, partner_name) select id, 'NAME' from auth.users where email = 'YOUR@EMAIL'
--   on conflict (user_id) do update set partner_name = excluded.partner_name;
