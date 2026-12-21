// Quick check that the Gemini API key works and which configured models answer.
//   npm run check:gemini
// Each model is tested on its own (no fallback, no retries), so you can see
// which models in GEMINI_CHAT_MODELS / GEMINI_FAST_MODELS are usable right now.
import "dotenv/config";
import { AI_CONFIG } from "../config/ai.js";
import { getClient, embedQuery } from "../services/gemini.js";

const ping = async (model) => {
    const start = Date.now();
    try {
        const response = await getClient().models.generateContent({
            model,
            contents: [{ role: "user", parts: [{ text: "Reply with exactly: OK" }] }],
            config: { maxOutputTokens: 1024, httpOptions: { timeout: 30_000 } },
        });
        const text = (response?.text ?? "").trim();
        return { ok: Boolean(text), ms: Date.now() - start, note: text ? `"${text.slice(0, 20)}"` : "empty response" };
    } catch (error) {
        const status = error.status ?? error.response?.status ?? (error.name === "AbortError" ? "timeout" : "network");
        return { ok: false, ms: Date.now() - start, note: `${status} ${String(error.message ?? "").replace(/\s+/g, " ").slice(0, 90)}` };
    }
};

console.log("\n🔑 Checking Gemini API access\n");
if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
    console.log("❌ GEMINI_API_KEY is not set in backend/.env");
    process.exit(1);
}

const results = {};
for (const model of new Set([...AI_CONFIG.models.chat, ...AI_CONFIG.models.fast])) {
    results[model] = await ping(model);
    const r = results[model];
    console.log(`${r.ok ? "✅" : "❌"} ${model.padEnd(26)} ${String(r.ms).padStart(6)} ms   ${r.note}`);
}

let embeddingsOk = true;
try {
    const vector = await embedQuery("hello world");
    console.log(`✅ ${AI_CONFIG.embeddingModel.padEnd(26)} embeddings, ${vector.length} dimensions`);
} catch (error) {
    embeddingsOk = false;
    console.log(`❌ ${AI_CONFIG.embeddingModel.padEnd(26)} ${error.code ?? ""} ${error.cause?.message ?? error.message}`);
}

console.log("");
for (const tier of ["chat", "fast"]) {
    const first = AI_CONFIG.models[tier].find((m) => results[m]?.ok);
    console.log(`${first ? "✅" : "❌"} ${tier} requests would be answered by: ${first ?? "no model right now"}`);
}

const anyFailed = !embeddingsOk || ["chat", "fast"].some((tier) => !AI_CONFIG.models[tier].some((m) => results[m]?.ok));
if (anyFailed) {
    console.log(`
Common fixes:
 • 400/401/403 "authentication failed": Google rejects unrestricted standard API keys.
   Create a new key in Google AI Studio or restrict your key to the Gemini API.
 • 404: a model name in GEMINI_CHAT_MODELS / GEMINI_FAST_MODELS doesn't exist.
 • 503/504/timeout: the model is overloaded; add another model to the list.
`);
    process.exit(1);
}
console.log("\nAll good ✅ (a ❌ on a single model is fine as long as a later model in its list works)\n");
