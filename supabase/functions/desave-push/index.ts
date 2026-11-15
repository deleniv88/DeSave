// DeSave push reminders for recurring payments.
// Deploy with: supabase functions deploy desave-push --no-verify-jwt
//   GET  ?mode=key          -> public push key for the phone (created on first call)
//   POST ?mode=test         -> test notification to the signed-in user's phones (Authorization: Bearer <user jwt>)
//   POST ?key=<cron_key>    -> daily run from pg_cron (desave-push.sql); add &dry=1 to only list what would be sent
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

type Cfg = { vapid_public: string; vapid_private: string; cron_key: string };
async function config(): Promise<Cfg> {
  const { data, error } = await admin.from("push_config").select("*").eq("id", 1).maybeSingle();
  if (error) throw new Error("push_config: " + error.message + " (run desave-push.sql)");
  if (data?.vapid_public && data?.vapid_private) return data as Cfg;
  const k = webpush.generateVAPIDKeys();
  const { data: row, error: e2 } = await admin.from("push_config")
    .upsert({ id: 1, vapid_public: k.publicKey, vapid_private: k.privateKey }).select("*").single();
  if (e2) throw new Error(e2.message);
  return row as Cfg;
}

type Sub = { id: string; user_id: string; endpoint: string; p256dh: string; auth: string; lang: string | null };
// iOS always shows the title, then "from DeSave", then the body: titles never repeat the app name.
// Encrypts the message for one phone and posts it to Apple / Google / Mozilla push service.
async function sendTo(sub: Sub, payload: unknown, cfg: Cfg): Promise<number> {
  const d = webpush.generateRequestDetails(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    JSON.stringify(payload),
    { vapidDetails: { subject: "https://deweb.studio", publicKey: cfg.vapid_public, privateKey: cfg.vapid_private }, TTL: 20 * 3600, urgency: "normal" },
  );
  const r = await fetch(d.endpoint, { method: "POST", headers: d.headers as Record<string, string>, body: d.body as Uint8Array });
  await r.body?.cancel();
  if (r.status === 404 || r.status === 410) await admin.from("push_subscriptions").delete().eq("id", sub.id); // phone unsubscribed
  return r.status;
}

// ---- dates (Warsaw) ----
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date());
const pad = (n: number) => String(n).padStart(2, "0");
const dim = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const mk = (y: number, m: number, day: number) => { y += Math.floor(m / 12); m = ((m % 12) + 12) % 12; return `${y}-${pad(m + 1)}-${pad(Math.min(day, dim(y, m)))}`; };
const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);

type Rec = { id: string; user_id: string; name: string; amount: number; currency: string | null; cycle: string; day: number; month: number | null;
  every_months: number | null; next_date: string | null; start_date: string | null; remind: number | null; trial: boolean | null; unused: boolean | null; active: boolean | null; kind: string };
// next due date on or after today, same rules as the apps: next_date is the anchor, moved by "Paid"
export function nextDue(r: Rec, today: string): string {
  const N = r.cycle === "y" ? 12 : Math.max(1, r.every_months || 1);
  const day = r.day || 10;
  let y: number, m: number;
  if (r.next_date) { y = +r.next_date.slice(0, 4); m = +r.next_date.slice(5, 7) - 1; const d0 = r.next_date; if (d0 >= today) return d0; }
  else { y = +today.slice(0, 4); m = r.cycle === "y" ? (r.month ?? 0) : +today.slice(5, 7) - 1; }
  let d = mk(y, m, day);
  for (let i = 0; d < today && i < 400; i++) { m += N; d = mk(y, m, day); }
  if (r.start_date && d < r.start_date) { const sy = +r.start_date.slice(0, 4), sm = +r.start_date.slice(5, 7) - 1; d = mk(sy, sm, day); if (d < r.start_date) d = mk(sy, sm + N, day); }
  return d;
}

// ---- texts ----
const T = (lang: string, pl: string, uk: string, en: string) => lang === "uk" ? uk : lang === "en" ? en : pl;
const money = (v: number, cur: string | null) => {
  const s = new Intl.NumberFormat("pl-PL", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 }).format(v);
  return !cur || cur === "PLN" ? `${s} zł` : `${s} ${cur}`;
};
const when = (n: number, lang: string) => n <= 0 ? T(lang, "dziś", "сьогодні", "today") : n === 1 ? T(lang, "jutro", "завтра", "tomorrow")
  : T(lang, `za ${n} dni`, `через ${n} дн.`, `in ${n} days`);
type Due = { r: Rec; due: string; n: number };
function message(list: Due[], lang: string) {
  const line = (x: Due) => {
    let s = `${x.r.name} — ${money(Number(x.r.amount), x.r.currency)}, ${when(x.n, lang)}`;
    if (x.r.trial) s += T(lang, " · koniec okresu próbnego", " · кінець пробного періоду", " · trial ends");
    else if (x.r.unused) s += T(lang, " · nie używasz — anulować?", " · не користуєшся — скасувати?", " · not used — cancel?");
    return s;
  };
  if (list.length === 1) {
    const x = list[0];
    const head = x.r.kind === "sub" ? T(lang, "Subskrypcja", "Підписка", "Subscription") : T(lang, "Płatność", "Оплата", "Payment");
    return { title: `${head}: ${x.r.name}`, body: line(x).replace(`${x.r.name} — `, "") };
  }
  const sum = list.filter((x) => !x.r.currency || x.r.currency === "PLN").reduce((a, x) => a + Number(x.r.amount), 0);
  return {
    title: T(lang, `${list.length} płatności wkrótce · ${money(sum, "PLN")}`, `${list.length} оплати незабаром · ${money(sum, "PLN")}`, `${list.length} payments soon · ${money(sum, "PLN")}`),
    body: list.map(line).join("\n"),
  };
}

async function daily(dry: boolean) {
  const cfg = await config();
  const today = todayIso();
  const { data: subs, error } = await admin.from("push_subscriptions").select("*");
  if (error) throw new Error(error.message);
  const users = [...new Set((subs ?? []).map((s: Sub) => s.user_id))];
  if (!users.length) return { users: 0, sent: 0 };
  const { data: recs, error: e2 } = await admin.from("recurring").select("*").in("user_id", users);
  if (e2) throw new Error(e2.message);
  const { data: logs } = await admin.from("push_log").select("recurring_id,due").in("user_id", users).gte("due", today);
  const done = new Set((logs ?? []).map((l) => `${l.recurring_id}|${l.due}`));
  const out: Record<string, unknown> = {};
  let sent = 0;
  for (const uid of users) {
    const list: Due[] = [];
    for (const r of (recs ?? []) as Rec[]) {
      if (r.user_id !== uid || r.active === false) continue;
      const remind = r.remind ?? 2;
      const win = r.trial ? Math.max(remind, 3) : remind;
      if (win < 0) continue; // reminders off for this payment
      const due = nextDue(r, today), n = days(today, due);
      if (n < 0 || n > win || done.has(`${r.id}|${due}`)) continue;
      list.push({ r, due, n });
    }
    if (!list.length) continue;
    list.sort((a, b) => a.n - b.n || Number(b.r.amount) - Number(a.r.amount));
    const mine = (subs ?? []).filter((s: Sub) => s.user_id === uid) as Sub[];
    if (dry) { out[uid] = { phones: mine.length, ...message(list, mine[0]?.lang || "pl") }; continue; }
    let ok = 0;
    for (const s of mine) {
      const st = await sendTo(s, { ...message(list, s.lang || "pl"), url: "/", tag: "desave-due" }, cfg).catch(() => 0);
      if (st >= 200 && st < 300) ok++;
    }
    if (ok) {
      sent++;
      await admin.from("push_log").upsert(list.map((x) => ({ recurring_id: x.r.id, due: x.due, user_id: uid })));
    }
  }
  return { today, users: users.length, sent, ...(dry ? { preview: out } : {}) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const u = new URL(req.url);
    const mode = u.searchParams.get("mode");
    if (mode === "key") return json({ key: (await config()).vapid_public });

    if (mode === "test") {
      const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: { user } } = await admin.auth.getUser(jwt);
      if (!user) return json({ error: "unauthorized" }, 401);
      const cfg = await config();
      const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", user.id);
      let ok = 0;
      for (const s of (subs ?? []) as Sub[]) {
        const l = s.lang || "pl";
        const st = await sendTo(s, { title: T(l, "Powiadomienia działają ✓", "Сповіщення працюють ✓", "Notifications work ✓"), body: T(l, "Przypomnimy o płatnościach przed terminem.", "Нагадаємо про оплати перед датою списання.", "We'll remind you before each payment."), url: "/", tag: "desave-test" }, cfg).catch(() => 0);
        if (st >= 200 && st < 300) ok++;
      }
      return json({ phones: subs?.length ?? 0, sent: ok });
    }

    const key = u.searchParams.get("key");
    if (key) {
      const cfg = await config();
      if (key !== cfg.cron_key) return json({ error: "forbidden" }, 403);
      return json(await daily(u.searchParams.get("dry") === "1"));
    }
    return json({ error: "mode" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
