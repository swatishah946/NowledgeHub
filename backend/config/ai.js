// Central place for every AI-related setting, so models and limits can be
// changed from environment variables without touching the code.

const int = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const nonNegativeInt = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const float = (value, fallback) => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

// "a, b ,c" -> ["a", "b", "c"]
export const parseModelList = (value) =>
    [...new Set(String(value ?? "").split(",").map((m) => m.trim()).filter(Boolean))];

// Model list for one task, tried in order until one answers.
//   GEMINI_CHAT_MODELS="gemini-3.8-flash,gemini-3.6-flash,..." replaces the whole list.
//   GEMINI_CHAT_MODEL (older single-model setting) is put in front of the defaults.
const modelChain = (listEnv, singleEnv, defaults) => {
    const list = parseModelList(listEnv);
    if (list.length) return list;
    return parseModelList([singleEnv, ...defaults].filter(Boolean).join(","));
};

// Default fallback order. To add a new Gemini model, put its name in the
// GEMINI_CHAT_MODELS / GEMINI_FAST_MODELS environment variable (no code change).
export const DEFAULT_MODELS = {
    // Chat, PDF answers and research reports: strongest Flash models first,
    // then the Flash-Lite models, which stay available when Flash is overloaded.
    chat: ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    // Quiz and roadmap JSON: fast, cheap models first, Flash models as backup.
    fast: ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-3.6-flash"],
};

const models = {
    chat: modelChain(process.env.GEMINI_CHAT_MODELS, process.env.GEMINI_CHAT_MODEL, DEFAULT_MODELS.chat),
    fast: modelChain(process.env.GEMINI_FAST_MODELS, process.env.GEMINI_FAST_MODEL, DEFAULT_MODELS.fast),
};

export const AI_CONFIG = {
    // Ordered model lists per task ("tier"). The first model that answers wins.
    models,
    // First (preferred) model of each list, used in logs and scripts.
    chatModel: models.chat[0],
    fastModel: models.fast[0],

    // Embeddings. gemini-embedding-2 is Google's recommended replacement for
    // gemini-embedding-001. 768 dimensions keeps each vector ~6 KB instead of
    // ~24 KB at 3072, which matters on the free Atlas tier.
    embeddingModel: process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-2",
    embeddingDimensions: int(process.env.EMBEDDING_DIMENSIONS, 768),
    embeddingBatchSize: 100, // Gemini batchEmbedContents accepts up to 100 inputs per call
    embeddingConcurrency: 2, // batches in flight at once, to stay under rate limits

    // Output caps. Gemini 3 "thinking" tokens count toward this limit, so the
    // caps leave room for reasoning plus the visible answer.
    maxOutputTokens: {
        chat: 8192,
        rag: 8192,
        research: 8192,
        json: 4096,
    },

    // Network behaviour for every Gemini call.
    // Timeout for the last model in a list (or a single-model call).
    requestTimeoutMs: int(process.env.GEMINI_TIMEOUT_MS, 60_000),
    // Shorter timeout for a model that still has a fallback behind it, so an
    // overloaded model is abandoned quickly instead of holding the user.
    fallbackTimeoutMs: int(process.env.GEMINI_FALLBACK_TIMEOUT_MS, 30_000),
    // Whole-request budget across all models; stays under the frontend's 2-minute timeout.
    totalTimeoutMs: int(process.env.GEMINI_TOTAL_TIMEOUT_MS, 100_000),
    // After a model fails with "busy" (429/5xx/timeout) it is skipped for this long.
    modelCooldownMs: int(process.env.GEMINI_MODEL_COOLDOWN_MS, 60_000),
    // A model name that doesn't exist (404) is skipped for longer.
    missingModelCooldownMs: 10 * 60_000,
    // Retries on the same model before moving to the next one. 0 = switch at once,
    // because an overloaded model rarely recovers within a few seconds.
    retriesPerModel: nonNegativeInt(process.env.GEMINI_RETRIES_PER_MODEL, 0),
    // Retries on the last model in the list, when there is nothing left to switch to.
    maxRetries: int(process.env.GEMINI_MAX_RETRIES, 3),
    retryBaseDelayMs: int(process.env.GEMINI_RETRY_BASE_MS, 1_000),
    retryMaxDelayMs: 10_000,

    // Chat memory: how many previous messages are sent back to the model.
    chatHistoryMessages: 10,
};

export const RAG_CONFIG = {
    chunkSize: 800,
    chunkOverlap: 200,
    separators: ["\n\n", "\n", ".", " "],
    topK: 5,
    // Atlas returns cosine scores normalised to 0..1 ((1 + cos) / 2).
    // 0.5 means cosine 0, i.e. unrelated text, so chunks below it are dropped.
    minScore: float(process.env.RAG_MIN_SCORE, 0.5),
    minTextLength: 100,
    maxChunksPerUpload: int(process.env.RAG_MAX_CHUNKS, 2000),
    maxQueryLength: 5000,
    vectorDbName: process.env.VECTOR_DB_NAME || "test",
    vectorCollection: process.env.VECTOR_COLLECTION || "vectordocuments",
    vectorIndexName: process.env.VECTOR_INDEX_NAME || "default",
};

export const RESEARCH_CONFIG = {
    searchDepth: "advanced",
    maxResults: 5,
    timeoutSeconds: 30,
    maxQueryLength: 500,
};
