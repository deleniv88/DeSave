// Shared helpers for DeSave functions: Groq calls, merchant names, category guessing.
export const GROQ_KEY = Deno.env.get("GROQ_KEY") ?? "";
export const VISION_MODEL = Deno.env.get("GROQ_VISION_MODEL") ?? "meta-llama/llama-4-scout-17b-16e-instruct";
export const TEXT_MODEL = Deno.env.get("GROQ_TEXT_MODEL") ?? "llama-3.1-8b-instant";

export const merchantKey = (s: string) =>
  String(s || "").toLowerCase()
    .replace(/sp\.?\s*z\s*o\.?\s*o\.?|\bs\.\s?a\.?$|\bsklep\b|\bnr\s*\d+/g, " ")
    .replace(/\.(pl|com|eu|net)\b/g, " ").replace(/[^a-ząćęłńóśźżа-яіїєґ ]/gi, " ").replace(/\s+/g, " ").trim()
    .split(" ").filter((w) => w.length > 1).reduce((acc: string[], w) => (acc.length === 0 || (acc.length === 1 && acc[0].length < 4) ? [...acc, w] : acc), [])
    .join(" "); // first word ("orlen", "biedronka"), or two when the first is short ("mr kebab")

export type Cat = { id: string; name: string };

export async function groq(model: string, messages: unknown[], maxTokens = 900) {
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${GROQ_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, temperature: 0.1, max_tokens: maxTokens, response_format: { type: "json_object" } }),
  });
  if (r.status === 429) throw new Error("limit");
  if (!r.ok) throw new Error(`groq ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const d = await r.json();
  return JSON.parse(d.choices?.[0]?.message?.content || "{}");
}

// categories are sent as short numbers (1, 2, 3…) and mapped back to ids
export const catList = (cats: Cat[]) => cats.map((c, i) => `${i + 1} = ${c.name}`).join("\n");
export const catAt = (cats: Cat[], n: unknown) => cats[Number(n) - 1]?.id ?? null;

export async function guessCategories(items: { merchant: string; amount?: number }[], cats: Cat[]) {
  const prompt = `Assign each payment to one expense category. Return JSON {"results":[{"i": payment index, "category": category number, "confidence": 0..1}]}.
Use only category numbers from the list. Payments (merchant names from card payments in Poland):
${items.map((x, i) => `${i}: ${x.merchant}${x.amount ? " — " + x.amount + " zł" : ""}`).join("\n")}
Categories:
${catList(cats)}`;
  const r = await groq(TEXT_MODEL, [{ role: "user", content: prompt }], 600);
  return (Array.isArray(r.results) ? r.results : []).map((x: any) => ({ i: Number(x.i), category_id: catAt(cats, x.category), confidence: Number(x.confidence) || 0.5 }));
}

