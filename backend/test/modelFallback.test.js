import "./env.js";
import test from "node:test";
import assert from "node:assert/strict";
import { AI_CONFIG, parseModelList } from "../config/ai.js";
import { generateText, generateJson, __setClientForTests, AIServiceError, shouldFallback } from "../services/gemini.js";

const httpError = (status, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });

// Fake Gemini client: `behaviour[model]` decides what each model does.
const fakeModels = (behaviour) => {
    const calls = [];
    __setClientForTests({
        models: {
            generateContent: async (req) => {
                calls.push(req.model);
                const b = behaviour[req.model] ?? behaviour.default;
                if (typeof b === "function") return b(req);
                if (b instanceof Error) throw b;
                return { text: b };
            },
        },
    });
    return calls;
};

test("parseModelList trims, drops blanks and duplicates", () => {
    assert.deepEqual(parseModelList(" a, b ,,a,c "), ["a", "b", "c"]);
    assert.deepEqual(parseModelList(undefined), []);
});

test("503 on the main model falls back to the next one", async () => {
    const calls = fakeModels({ "gemini-3.8-flash": httpError(503), default: "from fallback" });
    assert.equal(await generateText({ prompt: "x" }), "from fallback");
    assert.deepEqual(calls, ["gemini-3.8-flash", "gemini-3.6-flash"]);
});

test("timeouts, 504, 429 and 404 all move on until a model answers", async () => {
    const timeout = Object.assign(new Error("Request timed out"), { name: "AbortError" });
    const calls = fakeModels({
        "gemini-3.8-flash": timeout,
        "gemini-3.6-flash": httpError(504),
        "gemini-3.5-flash": httpError(429),
        "gemini-3.5-flash-lite": httpError(404, "model not found"),
        "gemini-3.1-flash-lite": "lite answer",
    });
    assert.equal(await generateText({ prompt: "x" }), "lite answer");
    assert.deepEqual(calls, AI_CONFIG.models.chat);
});

test("a failed model is skipped on the next request (circuit breaker)", async () => {
    const calls = fakeModels({ "gemini-3.8-flash": httpError(503), default: "ok" });
    await generateText({ prompt: "first" });
    calls.length = 0;
    await generateText({ prompt: "second" });
    assert.deepEqual(calls, ["gemini-3.6-flash"], "3.8 is cooling down, so it is not called again");
});

test("bad API key or bad request does NOT try other models", async () => {
    const calls = fakeModels({ default: httpError(400, "API key not valid. [API_KEY_INVALID]") });
    await assert.rejects(generateText({ prompt: "x" }), { code: "GEMINI_AUTH" });
    assert.equal(calls.length, 1);
});

test("safety-blocked answers are not retried on other models", async () => {
    const calls = fakeModels({ default: () => ({ text: "", candidates: [{ finishReason: "SAFETY" }] }) });
    await assert.rejects(generateText({ prompt: "x" }), { code: "GEMINI_EMPTY" });
    assert.equal(calls.length, 1);
});

test("an empty (not blocked) answer tries the next model", async () => {
    const calls = fakeModels({ "gemini-3.8-flash": () => ({ text: "" }), default: "real answer" });
    assert.equal(await generateText({ prompt: "x" }), "real answer");
    assert.deepEqual(calls, ["gemini-3.8-flash", "gemini-3.6-flash"]);
});

test("when every model is busy the user gets a clear 503", async () => {
    const calls = fakeModels({ default: httpError(503) });
    await assert.rejects(generateText({ prompt: "x" }), (err) => {
        assert.ok(err instanceof AIServiceError);
        assert.equal(err.status, 503);
        assert.equal(err.code, "GEMINI_UNAVAILABLE");
        return true;
    });
    // each model once, and the last one also gets its retries
    assert.equal(calls.length, AI_CONFIG.models.chat.length + AI_CONFIG.maxRetries);
});

test("if every model is cooling down, they are all tried again instead of refusing", async () => {
    fakeModels({ default: httpError(503) });
    await assert.rejects(generateText({ prompt: "x" })); // now every chat model is cooling down

    const calls = [];
    __setClientForTests(
        { models: { generateContent: async (req) => (calls.push(req.model), { text: "back online" }) } },
        { resetModelHealth: false }
    );
    assert.equal(await generateText({ prompt: "x" }), "back online");
    assert.deepEqual(calls, ["gemini-3.8-flash"]);
});

test("quiz/roadmap JSON uses the fast list, starting with Flash-Lite", async () => {
    const calls = fakeModels({ "gemini-3.5-flash-lite": httpError(503), default: '{"a":1}' });
    assert.deepEqual(await generateJson({ prompt: "x", schema: { type: "object" } }), { a: 1 });
    assert.deepEqual(calls, ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
});

test("shouldFallback: busy/missing yes, auth/bad request no", () => {
    for (const s of [404, 408, 429, 500, 502, 503, 504]) assert.equal(shouldFallback(httpError(s)), true, String(s));
    for (const s of [400, 401, 403]) assert.equal(shouldFallback(httpError(s)), false, String(s));
    assert.equal(shouldFallback(Object.assign(new Error("aborted"), { name: "AbortError" })), true);
});
