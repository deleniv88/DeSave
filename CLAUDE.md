# DeSave

PWA for tracking all recurring household payments (rent, utilities, phone, car insurance, subscriptions) plus everyday spending. Target: Poland, UI in PL / UA / EN. Test phase with friends; later a paid subscription (~5 $/month).

## Stack
- Static site, no build step on Vercel. `index.html` holds the whole app (HTML + CSS + JS in one file).
- Data: `localStorage` key `co-miesiac-v4-c` (per device, no accounts yet).
- Analytics: PostHog EU (`CM_CONFIG.posthogKey` at the top of `index.html`). No autocapture, no session recording. Never send amounts, payment names, name or photo.
- `sw.js`: offline shell. Bump `VERSION` whenever shipped files change.
- `manifest.webmanifest`, `icons/` (brand mark: white "D" with a round coin hole on a blue→violet gradient).
- `privacy.html`: privacy page in PL / UA / EN.

## Product decisions
- Home = variant C: tabs "Subskrypcje / Wydatki". Hero changes with the tab:
  - Subskrypcje: subscriptions only (streaming, cloud, gym): month total + paid/left bar, next month card, "Możesz zaoszczędzić".
  - Wydatki: everything spent this month (paid bills + paid subscriptions + expenses), daily average, top category; "Najbliższe opłaty" block with upcoming bills (rent, loan, utilities), then transactions where recurring rows are marked "Opłata cykliczna" / "Subskrypcja".
- Before a subscription charge (≤7 days) the app asks "Korzystasz z tej subskrypcji?" → "Nie używam" marks it unused and adds to savings.
- Onboarding: language → 2 info screens → pick regular payments (chips) → amounts + dates → app with own data. "Najpierw pokaż przykład" loads sample data; after the first own payment the app offers to remove the sample.
- Recurring payments have a type `p.type`: "bill" (rent, loans, utilities, phone, insurance) or "sub" (streaming, cloud, gym); default from category (rozrywka/chmura/zdrowie = sub), editable in the form. Bills live in Wydatki (fixed spending), subscriptions in Subskrypcje. "Korzystasz?", "Nie używam" and savings apply to subscriptions only. Analysis: Subskrypcje mode = subscriptions only; Wydatki mode = all spending with a bills / subscriptions / variable split.
- Partner / family, plans and data tools live in Profile; partner UI appears only after a partner is added.
- Analysis tab: Expenses / Subscriptions × Month / Year; 12-month bars, deltas vs previous month and a year ago (current month compares the same days), category donut with change chips; subscriptions show price increases from `p.hist` (`{to, a}` = old amount valid before `to`), share of spending, top in year scale.
- Custom expense categories in `S.customCats` (`{id:"c_…", name, color}`); notes in `note` on expenses and payments.
- Splash: animated brand mark, no progress bars.
- Mobile rules: inputs ≥16px (no iOS zoom), no horizontal scroll, `overscroll-behavior:none`, body margin 0, status-bar scrim in standalone mode.

## Web version (desktop)
- `web.html`: separate desktop app (sidebar layout like DeFin, DeSave style). `index.html` redirects screens ≥1024px with a fine pointer to `/web.html` (not in standalone PWA); `?m=1` keeps the mobile app (saved in `desave-prefer-mobile`), `?web=1` clears it.
- Data: the DeFin Supabase project (`kaiishbdzmpeojnverve`), email + password login (same accounts as DeFin). Tables `categories`, `transactions` (DeFin) + `recurring`, `user_settings` (DeSave) from `supabase/desave-on-defin.sql`.
- Before that SQL is run, DeFin fixed categories (`is_fixed` + `monthly_amount`, leaf only) are shown as read-only recurring payments; adding payments/subscriptions needs the SQL.
- Recurring with `auto_paid` (imported DeFin fixed costs) count as paid every month from `start_date` unless a real transaction exists in that category or with that `recurring_id`; DeFin `source='adjust'` rows are hidden in tables and ignored in fixed categories.
- "Zobacz przykład" = demo data in localStorage `desave-web-demo-v1`.

## Phone sync
- The phone app (`index.html`) can sign in (Profile → Synchronizacja, or "Mam już konto" on the first onboarding screen); flag `desave-sync-v1` in localStorage. Signed out = old local-only behaviour.
- Signed in: on open / pull-to-refresh / return to the app (>60 s) it pulls the DB into `S.items` (from `recurring`), `S.expenses` (expense `transactions` without `recurring_id`, not in categories used by a recurring payment), `S.customCats` (DB expense categories without `mkey`) and the partner (`user_settings.partner_name`). `save()` is wrapped: changes are diffed against the last snapshot and pushed (insert / update / delete).
- Mapping: item `date` ↔ `next_date`, `cycle` months ↔ `cycle` 'y' or `every_months`, `since` ↔ `start_date`, `k` ↔ `mkey`, `askedFor` ↔ `asked_for`; preset categories (food, dom…) become DB categories with `mkey`; expense `name` ↔ `note`, `note` ↔ `memo`; phone rows get `source='mobile'`.
- "Opłacone" on the phone moves `next_date`; the web treats occurrences before `next_date` as paid and its "Opłać" also moves `next_date`. All recurring payments are `auto_paid` (counted on their date).

## Inbox, receipts, Apple Pay
- SQL `supabase/desave-inbox.sql`: `transactions.status` ('ok' | 'pending'), `merchant`, `ai_conf`; tables `merchant_rules` (user + merchant_key → category) and `ingest_tokens` (personal link for the iOS Shortcut).
- `status='pending'` rows are the Inbox: not counted in DeSave totals until confirmed (web drawer "Do sprawdzenia", phone pill "📥"). Confirming saves `merchant_rules` so the shop gets that category next time. DeFin does not know `status` and counts pending rows.
- Edge functions (Deno, `supabase/functions`): `desave-ai` (JWT; `mode:"receipt"` reads a photo with Groq Qwen 3.8 27B (`qwen/qwen3.8-27b`) and returns groups per category; `mode:"categorize"`), `desave-ingest` (deploy with `--no-verify-jwt`; Shortcut POSTs `amount`, `merchant`, `card` with `?token=`; saves a pending expense, category from merchant_rules or Groq gpt-oss-20b). Shared helpers in `_shared/ai.ts`; secret `GROQ_KEY` (same as the DeFin bot); models overridable with `GROQ_VISION_MODEL` / `GROQ_TEXT_MODEL`.
- Receipt scan: web "Dodaj → Skanuj paragon", phone button in the new-expense sheet (signed in only). Image is shrunk to 1600 px JPEG before upload.

## Push reminders
- SQL `supabase/desave-push.sql`: `push_subscriptions` (one row per phone, RLS own), `push_log` (recurring_id + due, so each date is reminded once), `push_config` (VAPID keys + `cron_key`, no policies = service role only), pg_cron job `desave-push` daily 08:00 UTC calling the function via pg_net.
- Edge function `desave-push` (deploy `--no-verify-jwt`): `?mode=key` returns the public key (keys are generated on first call), `?mode=test` (user JWT) sends a test, `?key=<cron_key>` runs the daily check (`&dry=1` previews). Due date = `next_date` anchor or `day`/`month`/`every_months`; sent when days left ≤ `remind` (trial: ≥3, `remind<0` = off); one combined push per user. Uses `npm:web-push` only to build the encrypted request, sent with fetch; 404/410 removes the subscription.
- Phone: Profile → "Пуш-нагадування" (signed in only). On iPhone works only from the Home Screen app (iOS 16.4+). `sw.js` shows the notification and focuses the app on tap. Sign-out unsubscribes this phone first.

## Next stage (not done)
Supabase auth (Google + email magic link; Apple when native) with RLS per household, shared list with partner.

## Owner
Andrii Deleniv · deweb.studio
