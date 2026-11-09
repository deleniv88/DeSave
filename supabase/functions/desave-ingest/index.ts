// DeSave ingest: an iOS Shortcut sends each Apple Pay payment here.
// The payment is saved as an expense with status 'pending' (shown in the app's Inbox, not counted until confirmed).
// Deploy with --no-verify-jwt: the Shortcut authenticates with the personal token from DeSave → Settings.
// Secrets: GROQ_KEY. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { guessCategories, merchantKey, type Cat } from "../_shared/ai.ts";

const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const out = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: H });

// "45,20 zł", "PLN 1 234.50", "-12.99" -> 45.2 / 1234.5 / 12.99
export function parseAmount(v: unknown): number {
  let s = String(v ?? "").replace(/[^\d,.\-]/g, "");
  if (s.includes(",") && s.includes(".")) s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else s = s.replace(",", ".");
  const n = Math.abs(parseFloat(s));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}
const warsawDate = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw" }).format(new Date());

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  try {
    const url = new URL(req.url);
    let p: Record<string, unknown> = Object.fromEntries(url.searchParams);
    if (req.method === "POST") {
      const ct = req.headers.get("content-type") || "";
      if (ct.includes("json")) p = { ...p, ...(await req.json()) };
      else if (ct.includes("form")) p = { ...p, ...Object.fromEntries((await req.formData()).entries()) };
    }
    const token = String(p.token || "");
    if (token.length < 20) return out({ error: "token" }, 401);
    const amount = parseAmount(p.amount);
    // some banks send no shop name to Wallet: keep the payment anyway, the name can be fixed in the Inbox
    const merchant = (String(p.merchant || p.name || "").trim() || String(p.card || "").trim() || "Apple Pay").slice(0, 80);
    if (!amount) return out({ error: "amount is required" }, 400);

    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: tk } = await sb.from("ingest_tokens").select("user_id").eq("token", token).maybeSingle();
    if (!tk) return out({ error: "token" }, 401);
    const uid = tk.user_id as string;
    const key = merchantKey(merchant);

    // the same payment sent twice within 3 minutes is ignored
    const since = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    const { data: dup } = await sb.from("transactions").select("id").eq("user_id", uid).eq("source", "applepay")
      .eq("amount", amount).eq("note", merchant).gte("created_at", since).limit(1);
    if (dup && dup.length) return out({ ok: true, duplicate: true });

    // category: remembered for this shop, otherwise a guess from Groq
    let category_id: string | null = null, conf = 0;
    const { data: rule } = await sb.from("merchant_rules").select("category_id").eq("user_id", uid).eq("merchant_key", key).maybeSingle();
    if (rule) { category_id = rule.category_id; conf = 1; }
    else {
      const { data: rows } = await sb.from("categories").select("id,name,parent_id").eq("user_id", uid).eq("type", "expense");
      const byId = new Map((rows ?? []).map((c) => [c.id, c]));
      const cats: Cat[] = (rows ?? []).map((c) => ({ id: c.id, name: c.parent_id && byId.get(c.parent_id) ? `${byId.get(c.parent_id)!.name} · ${c.name}` : c.name }));
      if (cats.length) {
        try { const g = (await guessCategories([{ merchant, amount }], cats))[0]; if (g?.category_id) { category_id = g.category_id; conf = g.confidence; } }
        catch (_) { /* Groq limit or error: save without a category, the Inbox will ask */ }
      }
    }

    const { error } = await sb.from("transactions").insert({
      user_id: uid, type: "expense", amount, category_id, note: merchant, client: "", occurred_at: warsawDate(),
      source: "applepay", status: "pending", merchant: key, ai_conf: conf, memo: String(p.card || "").slice(0, 40),
    });
    if (error) throw error;
    return out({ ok: true });
  } catch (e) {
    return out({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
