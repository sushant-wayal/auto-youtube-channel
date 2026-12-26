import assert from "node:assert/strict";
import {
    LLM_USAGE_KEY_PREFIX,
    LLM_USAGE_TTL_SECONDS,
    aggregateDailyHashes,
    extractUsageMetrics,
    recordLlmUsage,
    fetchLlmUsageSummary,
    type MinimalRedisLike,
} from "../website/lib/ai/llm-usage-tracker";

function createFakeRedis(): {
    client: MinimalRedisLike;
    hashes: Map<string, Record<string, string>>;
    ttls: Map<string, number>;
} {
    const hashes = new Map<string, Record<string, string>>();
    const ttls = new Map<string, number>();

    const client: MinimalRedisLike = {
        pipeline() {
            const ops: Array<() => [Error | null, unknown]> = [];
            return {
                hincrby(key: string, field: string, increment: number) {
                    ops.push(() => {
                        const hash = hashes.get(key) || {};
                        hash[field] = String((Number(hash[field] || 0) || 0) + increment);
                        hashes.set(key, hash);
                        return [null, Number(hash[field])];
                    });
                    return this;
                },
                expire(key: string, seconds: number) {
                    ops.push(() => {
                        ttls.set(key, seconds);
                        return [null, 1];
                    });
                    return this;
                },
                hgetall(key: string) {
                    ops.push(() => [null, { ...(hashes.get(key) || {}) }]);
                    return this;
                },
                async exec() {
                    return ops.map((fn) => fn());
                },
            };
        },
    };

    return { client, hashes, ttls };
}

async function run() {
    // 1. Missing or empty usageMetadata is skipped cleanly.
    assert.equal(extractUsageMetrics(undefined), null);
    assert.equal(extractUsageMetrics(null), null);
    assert.equal(extractUsageMetrics({}), null);

    // 2. promptTokenCount includes cachedContentTokenCount; uncached must be subtracted.
    const m = extractUsageMetrics({
        promptTokenCount: 1000,
        cachedContentTokenCount: 600,
        candidatesTokenCount: 250,
        thoughtsTokenCount: 50,
        totalTokenCount: 1300,
    });
    assert.deepEqual(m, {
        uncachedInputTokens: 400,
        cachedInputTokens: 600,
        outputTokens: 250,
        thoughtTokens: 50,
        totalTokens: 1300,
        cacheHit: true,
    });

    // 3. Guard against negative uncached input if cached > prompt.
    const clamped = extractUsageMetrics({
        promptTokenCount: 100,
        cachedContentTokenCount: 150,
        candidatesTokenCount: 10,
    });
    assert.equal(clamped?.uncachedInputTokens, 0);
    assert.equal(clamped?.cachedInputTokens, 150);

    // 4. Record + TTL + aggregation math.
    const fake = createFakeRedis();
    const day1 = new Date();
    const ok1 = await recordLlmUsage(
        {
            feature: "scene_html",
            model: "gemini-3.8-flash",
            usageMetadata: {
                promptTokenCount: 1000,
                cachedContentTokenCount: 400,
                candidatesTokenCount: 500,
                thoughtsTokenCount: 100,
            },
            now: day1,
        },
        fake.client,
    );
    const ok2 = await recordLlmUsage(
        {
            feature: "scene_html",
            model: "gemini-3.8-flash",
            usageMetadata: {
                promptTokenCount: 2000,
                cachedContentTokenCount: 0,
                candidatesTokenCount: 700,
                thoughtsTokenCount: 0,
            },
            now: day1,
        },
        fake.client,
    );
    assert.equal(ok1, true);
    assert.equal(ok2, true);

    const expectedKey = `${LLM_USAGE_KEY_PREFIX}${day1.toISOString().slice(0, 10)}`;
    assert.equal(fake.ttls.get(expectedKey), LLM_USAGE_TTL_SECONDS);

    const summary = await fetchLlmUsageSummary(7, fake.client);
    assert.equal(summary.totals.calls, 2);
    assert.equal(summary.totals.avgUncachedIn, 1300); // (600 + 2000) / 2
    assert.equal(summary.totals.avgCachedIn, 200); // (400 + 0) / 2
    assert.equal(summary.totals.avgTotalIn, 1500);
    assert.equal(summary.totals.avgOut, 600); // (500 + 700) / 2
    assert.equal(summary.totals.avgThought, 50);
    assert.equal(summary.totals.cacheHitRate, 0.5);
    assert.equal(summary.byFeature.length, 1);
    assert.equal(summary.byFeature[0].feature, "scene_html");
    assert.equal(summary.byModel[0].model, "gemini-3.8-flash");
    assert.equal(summary.byModel[0].todayCalls, 2);

    // 5. Verify todayCalls only counts the latest day in the window.
    const multiDay = aggregateDailyHashes(
        ["2026-12-25", "2026-12-26"],
        [
            { "f:scene_html|m:gemini-3.8-flash|calls": "5", "f:scene_html|m:gemini-3.8-flash|total": "5000" },
            {
                "f:scene_html_fix|m:gemini-3.8-flash|calls": "2",
                "f:scene_html_fix|m:gemini-3.8-flash|total": "3000",
                "f:scene_visual_critique|m:gemini-3.5-flash-lite|calls": "4",
                "f:scene_visual_critique|m:gemini-3.5-flash-lite|total": "1200",
            },
        ],
    );
    const m38 = multiDay.byModel.find((m) => m.model === "gemini-3.8-flash");
    const m35 = multiDay.byModel.find((m) => m.model === "gemini-3.5-flash-lite");
    assert.equal(m38?.calls, 7);
    assert.equal(m38?.todayCalls, 2);
    assert.equal(m35?.todayCalls, 4);

    // 5. Redis error must never throw.
    const brokenRedis: MinimalRedisLike = {
        pipeline() {
            return {
                hincrby() { return this; },
                expire() { return this; },
                hgetall() { return this; },
                async exec() { throw new Error("Redis down"); },
            };
        },
    };
    const okBroken = await recordLlmUsage(
        {
            feature: "comment_reply",
            model: "gemini-3.8-flash",
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
        },
        brokenRedis,
    );
    assert.equal(okBroken, false);

    console.log("PASS: llm-usage-tracker tests");
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
