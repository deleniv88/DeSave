// DeSave AI: read a receipt photo or guess categories, using Groq.
// Called from the app with the signed-in user's token (supabase.functions.invoke).
// Secrets: GROQ_KEY (already set for the Telegram bot). SUPABASE_URL / SUPABASE_ANON_KEY are provided by Supabase.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { catAt, catList, groq, guessCategories, merchantKey, VISION_MODEL, GROQ_KEY, type Cat } from "../_shared/ai.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function readReceipt(image: string, cats: Cat[]) {
  const prompt = `You read a shop receipt photo (usually Polish). Return JSON only:
{"merchant": shop name, "date": "YYYY-MM-DD" or null, "total": number (the final sum to pay),
 "items": [{"name": short item name, "amount": number (final price of the line, after discounts), "category": category number from the list}]}
Rules: use only category numbers from the list; pick the closest one. Group of items with discounts: use the price after discount.
If the photo is not a receipt, return {"error":"not_receipt"}.
Categories:
${catList(cats)}`;
  return await groq(VISION_MODEL, [{
    role: "user",
    content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: image } }],
  }], 1500);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!GROQ_KEY) return json({ error: "GROQ_KEY is not set" }, 500);
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return json({ error: "unauthorized" }, 401);

    const body = await req.json();
    const { data: catRows } = await sb.from("categories").select("id,name,parent_id,type").eq("type", "expense");
    const byId = new Map((catRows ?? []).map((c) => [c.id, c]));
    const cats: Cat[] = (catRows ?? []).map((c) => ({ id: c.id, name: c.parent_id && byId.get(c.parent_id) ? `${byId.get(c.parent_id)!.name} · ${c.name}` : c.name }));
    if (!cats.length) return json({ error: "no categories" }, 400);
    const { data: rules } = await sb.from("merchant_rules").select("merchant_key,category_id");
    const ruleOf = (m: string) => (rules ?? []).find((r) => r.merchant_key === merchantKey(m))?.category_id ?? null;

    if (body.mode === "receipt") {
      if (typeof body.image !== "string" || !body.image.startsWith("data:image/")) return json({ error: "image" }, 400);
      if (body.image.length > 5_500_000) return json({ error: "too_big" }, 413);
      const r = await readReceipt(body.image, cats);
      if (r.error) return json({ error: r.error }, 422);
      const fallback = ruleOf(r.merchant || "");
      const items = (Array.isArray(r.items) ? r.items : []).map((it: any) => ({
        name: String(it.name || "").slice(0, 80), amount: Math.round(Number(it.amount || 0) * 100) / 100,
        category_id: catAt(cats, it.category) || fallback,
      })).filter((it: any) => it.amount !== 0);
      // one entry per category, ready to save as expenses
      const groups: Record<string, { category_id: string | null; amount: number; items: string[] }> = {};
      for (const it of items) {
        const k = it.category_id ?? "none";
        groups[k] ??= { category_id: it.category_id, amount: 0, items: [] };
        groups[k].amount = Math.round((groups[k].amount + it.amount) * 100) / 100;
        groups[k].items.push(it.name);
      }
      return json({
        merchant: r.merchant || "", merchant_key: merchantKey(r.merchant || ""), date: /^\d{4}-\d{2}-\d{2}$/.test(r.date || "") ? r.date : null,
        total: Math.round(Number(r.total || 0) * 100) / 100, items, groups: Object.values(groups).sort((a, b) => b.amount - a.amount),
      });
    }

    if (body.mode === "categorize") {
      const list: { merchant: string; amount?: number }[] = (Array.isArray(body.items) ? body.items : []).slice(0, 40).map((x: any) => ({ merchant: String(x.merchant || ""), amount: Number(x.amount) || undefined }));
      const out: { category_id: string | null; confidence: number }[] = list.map((x) => ({ category_id: ruleOf(x.merchant), confidence: ruleOf(x.merchant) ? 1 : 0 }));
      const ask = list.map((x, i: number) => ({ ...x, i })).filter((_x, i: number) => !out[i].category_id);
      if (ask.length) {
        const res = await guessCategories(ask, cats);
        for (const g of res) { const j = ask[g.i]?.i; if (j != null && g.category_id) out[j] = { category_id: g.category_id, confidence: g.confidence }; }
      }
      return json({ results: out });
    }
    return json({ error: "mode" }, 400);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return json({ error: msg === "limit" ? "limit" : msg }, msg === "limit" ? 429 : 500);
  }
});
