// Thin wrapper around the official Google Gen AI SDK (@google/genai).
// Every call goes through withRetry (exponential backoff + jitter) and has a
// per-attempt timeout, so a slow or rate-limited Gemini call can't hang a request.

import { GoogleGenAI } from "@google/genai";
import { AI_CONFIG } from "../config/ai.js";
import { withRetry, getStatus, isRetryableError } from "../utils/retry.js";

export class AIServiceError extends Error {
    constructor(message, { status = 502, code = "AI_ERROR", cause } = {}) {
        super(message);
        this.name = "AIServiceError";
        this.status = status;
        this.code = code;
        this.cause = cause;
    }
}

let client = null;

const getApiKey = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

export const getClient = () => {
    if (client) return client;
    const apiKey = getApiKey();
    if (!apiKey) {
        throw new AIServiceError("AI service is not configured on the server.", {
            status: 503,
            code: "GEMINI_KEY_MISSING",
        });
    }
    client = new GoogleGenAI({ apiKey });
    return client;
};

// Lets tests inject a fake client.
export const __setClientForTests = (fake, { resetModelHealth = true } = {}) => {
    client = fake;
    if (resetModelHealth) modelCooldowns.clear();
};

// Turns raw SDK errors into errors with a safe message for users and a
// clear hint in the server logs (most production failures are key problems).
export const toAIServiceError = (error) => {
    if (error instanceof AIServiceError) return error;
    const status = Number(getStatus(error));
    const raw = String(error?.message ?? "");

    if (/API key not valid|API_KEY_INVALID|unregistered callers|unrestricted|API key expired|key.{0,40}blocked|blocked.{0,40}key/i.test(raw) || status === 401) {
        console.error(
            "❌ Gemini rejected the API key. Create a new key in Google AI Studio (new keys are auth keys) " +
            "or restrict your existing key to the Gemini API, then update GEMINI_API_KEY."
        );
        return new AIServiceError("AI service authentication failed. Please try again later.", {
            status: 503,
            code: "GEMINI_AUTH",
            cause: error,
        });
    }
    if (status === 403) {
        console.error("❌ Gemini returned 403 PERMISSION_DENIED. Check the key's restrictions and that the Gemini API is enabled for its project.");
        return new AIServiceError("AI service authentication failed. Please try again later.", {
            status: 503,
            code: "GEMINI_PERMISSION",
            cause: error,
        });
    }
    if (status === 404) {
        console.error(`❌ Gemini model not found: ${raw}`);
        return new AIServiceError("The configured AI model is unavailable.", { status: 503, code: "GEMINI_MODEL", cause: error });
    }
    if (status === 429) {
        return new AIServiceError("The AI service is busy right now. Please try again in a minute.", {
            status: 429,
            code: "GEMINI_RATE_LIMIT",
            cause: error,
        });
    }
    if (error?.name === "AbortError" || /timed? ?out|aborted/i.test(raw)) {
        return new AIServiceError("The AI service took too long to respond. Please try again.", {
            status: 504,
            code: "GEMINI_TIMEOUT",
            cause: error,
        });
    }
    return new AIServiceError("The AI service failed to respond. Please try again.", {
        status: 502,
        code: "GEMINI_ERROR",
        cause: error,
    });
};

const retryOptions = (label, retries) => ({
    retries,
    baseDelayMs: AI_CONFIG.retryBaseDelayMs,
    maxDelayMs: AI_CONFIG.retryMaxDelayMs,
    onRetry: (error, attempt, delay) =>
        console.warn(`⚠️ ${label} failed (status ${getStatus(error) ?? "network"}), retry ${attempt}/${retries} in ${delay}ms`),
});

const callWithRetry = (label, fn) =>
    withRetry(fn, retryOptions(label, AI_CONFIG.maxRetries)).catch((error) => {
        throw toAIServiceError(error);
    });

const httpOptions = (timeout = AI_CONFIG.requestTimeoutMs) => ({ timeout });

/* ----------------------------- Model fallback ----------------------------- */

// model -> timestamp until which the model is skipped (it recently failed as busy/missing).
const modelCooldowns = new Map();

export const __resetModelHealthForTests = () => modelCooldowns.clear();

const isCoolingDown = (model, now = Date.now()) => (modelCooldowns.get(model) ?? 0) > now;

const isTimeoutError = (error) =>
    error?.name === "AbortError" || /timed? ?out|aborted/i.test(String(error?.message ?? ""));

const FALLBACK_STATUS = new Set([404, 408, 429, 500, 502, 503, 504]);

/**
 * Should we try the next model after this error?
 * Yes for "this model is busy, down or missing". No for problems that would
 * fail the same way on every model: bad API key (400/401/403), bad request,
 * or content blocked by safety filters.
 */
export const shouldFallback = (error) => {
    if (error?.fallback === false) return false;
    if (error?.fallback === true) return true;
    const status = Number(getStatus(error));
    if (status) return FALLBACK_STATUS.has(status);
    return isTimeoutError(error) || isRetryableError(error);
};

const BLOCKED_FINISH_REASONS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"]);

/** The models to try for a request, in order: configured list minus the ones cooling down. */
export const modelsToTry = ({ tier = "chat", model } = {}) => {
    if (model) return [model]; // explicit single model (scripts, checks)
    const list = AI_CONFIG.models[tier] ?? AI_CONFIG.models.chat;
    const healthy = list.filter((m) => !isCoolingDown(m));
    // If every model failed recently, try them all again rather than refusing outright.
    return healthy.length ? healthy : list;
};

/**
 * Runs `call(model, timeoutMs)` on each model in turn until one succeeds.
 * - Busy/missing models are skipped for a while (a simple circuit breaker).
 * - Models with a fallback behind them get a shorter timeout and no retries.
 * - The whole thing stays inside AI_CONFIG.totalTimeoutMs.
 */
export async function withModelFallback(models, call) {
    const deadline = Date.now() + AI_CONFIG.totalTimeoutMs;
    let lastError;

    for (let i = 0; i < models.length; i++) {
        const model = models[i];
        const isLast = i === models.length - 1;
        const remaining = deadline - Date.now();
        if (remaining < 2_000) break;

        const baseTimeout = isLast ? AI_CONFIG.requestTimeoutMs : AI_CONFIG.fallbackTimeoutMs;
        const retries = isLast ? AI_CONFIG.maxRetries : AI_CONFIG.retriesPerModel;
        const attempt = () => {
            const timeout = Math.min(baseTimeout, deadline - Date.now());
            if (timeout < 1_000) throw Object.assign(new Error("AI request time budget used up"), { name: "AbortError" });
            return call(model, timeout);
        };

        try {
            const result = await withRetry(attempt, {
                ...retryOptions(`Gemini ${model}`, retries),
                // Our own errors (empty/blocked answers) are not retried on the same model,
                // and no retry starts once the time budget is nearly used up.
                shouldRetry: (error) =>
                    !(error instanceof AIServiceError) && isRetryableError(error) && deadline - Date.now() > 2_000,
            });
            modelCooldowns.delete(model);
            if (i > 0) console.warn(`↪️ Answered by fallback model ${model} (preferred: ${models[0]})`);
            return result;
        } catch (error) {
            lastError = error;
            if (!shouldFallback(error)) break;

            const status = Number(getStatus(error));
            const cooldown = status === 404 ? AI_CONFIG.missingModelCooldownMs : AI_CONFIG.modelCooldownMs;
            if (models.length > 1) modelCooldowns.set(model, Date.now() + cooldown);

            const reason = status || (isTimeoutError(error) ? "timeout" : error?.code ?? "network");
            if (status === 404) console.error(`❌ Gemini model "${model}" not found. Check GEMINI_CHAT_MODELS / GEMINI_FAST_MODELS.`);
            console.warn(
                isLast || models.length === 1
                    ? `⚠️ Gemini ${model} unavailable (${reason}); no fallback model left`
                    : `⚠️ Gemini ${model} unavailable (${reason}) → trying ${models[i + 1]}`
            );
        }
    }

    if (lastError instanceof AIServiceError) throw lastError;
    if (!lastError || shouldFallback(lastError)) {
        if (lastError && Number(getStatus(lastError)) === 404 && models.length === 1) throw toAIServiceError(lastError);
        throw new AIServiceError("The AI service is busy right now. Please try again in a minute.", {
            status: 503,
            code: "GEMINI_UNAVAILABLE",
            cause: lastError,
        });
    }
    throw toAIServiceError(lastError);
}

/**
 * messages: [{ role: "user" | "model", text }]. The last message must be from
 * the user (Gemini 3 rejects requests that end with a model turn).
 */
export const toContents = (messages) =>
    messages
        .filter((m) => m && typeof m.text === "string" && m.text.trim())
        .map((m) => ({ role: m.role === "model" ? "model" : "user", parts: [{ text: m.text }] }));

/**
 * tier: "chat" (chat, PDF answers, research) or "fast" (quiz/roadmap JSON).
 * Tries each model of the tier in order until one answers.
 * Pass `model` to use exactly one model with no fallback.
 */
export async function generateText({ tier = "chat", model, system, messages, prompt, maxOutputTokens = AI_CONFIG.maxOutputTokens.chat, json }) {
    const contents = messages ? toContents(messages) : toContents([{ role: "user", text: prompt }]);
    if (!contents.length || contents[contents.length - 1].role !== "user") {
        throw new AIServiceError("Invalid AI request.", { status: 400, code: "BAD_AI_REQUEST" });
    }

    const baseConfig = { maxOutputTokens };
    if (system) baseConfig.systemInstruction = system;
    if (json) {
        baseConfig.responseMimeType = "application/json";
        if (json.schema) baseConfig.responseJsonSchema = json.schema;
    }

    const ai = getClient();
    return withModelFallback(modelsToTry({ tier, model }), async (currentModel, timeout) => {
        const config = { ...baseConfig, httpOptions: httpOptions(timeout) };
        const response = await ai.models.generateContent({ model: currentModel, contents, config });

        const text = response?.text;
        if (!text || !text.trim()) {
            const finish = response?.candidates?.[0]?.finishReason;
            const blocked = response?.promptFeedback?.blockReason || BLOCKED_FINISH_REASONS.has(finish);
            console.error(`❌ Empty Gemini response from ${currentModel} (finishReason=${finish}, blockReason=${response?.promptFeedback?.blockReason})`);
            const error = new AIServiceError(
                blocked ? "This request was blocked by the AI safety filters." : "The AI returned an empty response. Please try again.",
                { status: 502, code: "GEMINI_EMPTY" }
            );
            // A blank answer may be a glitch of this model, so try the next one; a safety block would repeat.
            error.fallback = !blocked;
            throw error;
        }
        if (response?.candidates?.[0]?.finishReason === "MAX_TOKENS") {
            console.warn(`⚠️ Gemini ${currentModel} hit maxOutputTokens (${maxOutputTokens}); answer may be cut short.`);
        }
        return text;
    });
}

// Pulls the first JSON object out of a model response, even if it is wrapped
// in ```json fences or surrounded by stray text.
export const extractJson = (text) => {
    const cleaned = String(text).replace(/```(?:json)?/gi, "").trim();
    try {
        return JSON.parse(cleaned);
    } catch {
        const start = cleaned.indexOf("{");
        const end = cleaned.lastIndexOf("}");
        if (start !== -1 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
        throw new AIServiceError("The AI returned invalid data. Please try again.", { status: 502, code: "GEMINI_BAD_JSON" });
    }
};

export async function generateJson({ tier = "fast", model, system, prompt, schema, maxOutputTokens = AI_CONFIG.maxOutputTokens.json }) {
    const text = await generateText({ tier, model, system, prompt, maxOutputTokens, json: { schema } });
    try {
        return extractJson(text);
    } catch (error) {
        throw error instanceof AIServiceError
            ? error
            : new AIServiceError("The AI returned invalid data. Please try again.", { status: 502, code: "GEMINI_BAD_JSON" });
    }
}

/* ------------------------------- Embeddings ------------------------------- */

const isEmbedding2 = (model) => model.includes("gemini-embedding-2");

// gemini-embedding-2 has no taskType; Google recommends text prefixes instead.
const formatForEmbedding = (text, kind, title, model) => {
    if (!isEmbedding2(model)) return text;
    return kind === "query"
        ? `task: search result | query: ${text}`
        : `title: ${title || "none"} | text: ${text}`;
};

export const normalize = (vector) => {
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    return norm > 0 ? vector.map((v) => v / norm) : vector;
};

async function embedBatch(texts, { kind, titles, model, dimensions }) {
    const config = { outputDimensionality: dimensions, httpOptions: httpOptions() };
    if (!isEmbedding2(model)) config.taskType = kind === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT";

    // Each text is its own Content object. Passing plain strings to
    // gemini-embedding-2 would merge them into ONE embedding.
    const contents = texts.map((text, i) => ({
        role: "user",
        parts: [{ text: formatForEmbedding(text, kind, titles?.[i], model) }],
    }));

    const ai = getClient();
    const response = await callWithRetry(`Embedding ${model}`, () =>
        ai.models.embedContent({ model, contents, config })
    );
    return (response?.embeddings ?? []).map((e) => e?.values ?? []);
}

const assertVectors = (vectors, count, dimensions) => {
    if (vectors.length !== count) return false;
    return vectors.every((v) => Array.isArray(v) && v.length === dimensions);
};

/**
 * Embeds texts and guarantees one vector of the right size per text.
 * Throws instead of silently storing empty vectors.
 */
export async function embedTexts(texts, { kind = "document", titles } = {}) {
    const model = AI_CONFIG.embeddingModel;
    const dimensions = AI_CONFIG.embeddingDimensions;
    const batchSize = AI_CONFIG.embeddingBatchSize;

    const batches = [];
    for (let i = 0; i < texts.length; i += batchSize) {
        batches.push({ start: i, texts: texts.slice(i, i + batchSize), titles: titles?.slice(i, i + batchSize) });
    }

    const results = new Array(batches.length);
    let next = 0;
    const worker = async () => {
        while (next < batches.length) {
            const index = next++;
            const batch = batches[index];
            let vectors = await embedBatch(batch.texts, { kind, titles: batch.titles, model, dimensions });
            if (!assertVectors(vectors, batch.texts.length, dimensions) && batch.texts.length > 1) {
                // Fallback: embed one at a time if the batch response looks wrong.
                vectors = [];
                for (let j = 0; j < batch.texts.length; j++) {
                    const [single] = await embedBatch([batch.texts[j]], {
                        kind,
                        titles: batch.titles ? [batch.titles[j]] : undefined,
                        model,
                        dimensions,
                    });
                    vectors.push(single ?? []);
                }
            }
            if (!assertVectors(vectors, batch.texts.length, dimensions)) {
                throw new AIServiceError("Embedding failed: the AI returned incomplete vectors.", {
                    status: 502,
                    code: "EMBEDDING_INVALID",
                });
            }
            results[index] = vectors.map(normalize);
        }
    };

    const workers = Array.from({ length: Math.min(AI_CONFIG.embeddingConcurrency, batches.length) }, worker);
    await Promise.all(workers);
    return results.flat();
}

export async function embedQuery(text) {
    const [vector] = await embedTexts([text], { kind: "query" });
    return vector;
}
