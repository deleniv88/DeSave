// Shared helpers for DeSave functions: Groq calls, merchant names, category guessing.
export const GROQ_KEY = Deno.env.get("GROQ_KEY") ?? "";
export const VISION_MODEL = Deno.env.get("GROQ_VISION_MODEL") ?? "qwen/qwen3.8-27b";
export const TEXT_MODEL = Deno.env.get("GROQ_TEXT_MODEL") ?? "openai/gpt-oss-20b";

export const merchantKey = (s: string) =>
  String(s || "").toLowerCase()
    .replace(/sp\.?\s*z\s*o\.?\s*o\.?|\bs\.\s?a\.?$|\bsklep\b|\bnr\s*\d+/g, " ")
    .replace(/\.(pl|com|eu|net)\b/g, " ").replace(/[^a-ząćęłńóśźżа-яіїєґ ]/gi, " ").replace(/\s+/g, " ").trim()
    .split(" ").filter((w) => w.length > 1).reduce((acc: string[], w) => (acc.length === 0 || (acc.length === 1 && acc[0].length < 4) ? [...acc, w] : acc), [])
    .join(" "); // first word ("orlen", "biedronka"), or two when the first is short ("mr kebab")

export type Cat = { id: string; name: string };

// Groq retires models often: the request first asks the model to skip its "thinking" text,
// and if the model rejects those extras (400) it is sent again in the plain form.
function extras(model: string) {
  if (/gpt-oss/.test(model)) return { reasoning_effort: "low" };
  if (/qwen/.test(model)) return { reasoning_format: "hidden" };
  return {};
}
function parseJSON(text: string) {
  const t = String(text || "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(json)?/g, "");
  try { return JSON.parse(t); } catch { /* take the outer {...} */ }
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  return a >= 0 && b > a ? JSON.parse(t.slice(a, b + 1)) : {};
}
export async function groq(model: string, messages: unknown[], maxTokens = 900) {
  const base = { model, messages, temperature: 0.1, max_tokens: maxTokens + 1500 };
  const tries = [{ ...base, ...extras(model), response_format: { type: "json_object" } }, { ...base, response_format: { type: "json_object" } }, base];
  let last = "";
  for (const body of tries) {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${GROQ_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.status === 429) throw new Error("limit");
    if (r.status === 400) { last = (await r.text()).slice(0, 200); continue; }
    if (!r.ok) throw new Error(`groq ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const d = await r.json();
    return parseJSON(d.choices?.[0]?.message?.content || "{}");
  }
  throw new Error(`groq 400: ${last}`);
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

