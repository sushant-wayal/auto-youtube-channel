import Redis from "ioredis";

export const LLM_USAGE_KEY_PREFIX = "llm:usage:day:";
export const LLM_USAGE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

export interface GeminiUsageMetadata {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
}

export interface ExtractedTokenUsage {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    cacheHit: boolean;
}

export interface LlmUsageRecordInput {
    feature: string;
    model: string;
    usageMetadata?: GeminiUsageMetadata | null;
    now?: Date;
}

export interface FeatureModelUsage {
    feature: string;
    model: string;
    calls: number;
    cacheHits: number;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
}

export interface AggregatedUsageBucket {
    calls: number;
    cacheHits: number;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    totalInputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    avgUncachedIn: number;
    avgCachedIn: number;
    avgTotalIn: number;
    avgOut: number;
    avgThought: number;
    cacheHitRate: number;
    cachedTokenShare: number;
}

export interface FeatureUsageSummary extends AggregatedUsageBucket {
    feature: string;
    models: Array<AggregatedUsageBucket & { model: string }>;
}

export interface ModelUsageSummary extends AggregatedUsageBucket {
    model: string;
    todayCalls: number;
}

export interface DailyUsageSummary extends AggregatedUsageBucket {
    date: string;
}

export interface LlmUsageResponse {
    ok: true;
    days: number;
    totals: AggregatedUsageBucket;
    byFeature: FeatureUsageSummary[];
    byModel: ModelUsageSummary[];
    daily: DailyUsageSummary[];
}

export function formatUtcDayKey(date: Date = new Date()): string {
    return `${LLM_USAGE_KEY_PREFIX}${date.toISOString().slice(0, 10)}`;
}

export function getLastUtcDates(days: number, now: Date = new Date()): string[] {
    const safeDays = Math.min(30, Math.max(1, Math.floor(days)));
    const dates: string[] = [];
    for (let i = safeDays - 1; i >= 0; i--) {
        const d = new Date(now.getTime() - i * 86_400_000);
        dates.push(d.toISOString().slice(0, 10));
    }
    return dates;
}

function sanitizeSegment(raw: string): string {
    const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "_");
    return cleaned || "unknown";
}

function nonNegInt(value: unknown): number {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.round(n);
}

/**
 * Normalizes Gemini usageMetadata.
 * Returns null when usageMetadata is missing so averages are never diluted with zeroes.
 */
export function extractUsageMetrics(
    usageMetadata?: GeminiUsageMetadata | null,
): ExtractedTokenUsage | null {
    if (!usageMetadata || typeof usageMetadata !== "object") return null;

    const hasAnyField =
        usageMetadata.promptTokenCount !== undefined ||
        usageMetadata.candidatesTokenCount !== undefined ||
        usageMetadata.totalTokenCount !== undefined ||
        usageMetadata.cachedContentTokenCount !== undefined ||
        usageMetadata.thoughtsTokenCount !== undefined;
    if (!hasAnyField) return null;

    const promptTokens = nonNegInt(usageMetadata.promptTokenCount);
    const cachedInputTokens = nonNegInt(usageMetadata.cachedContentTokenCount);
    // In @google/genai, promptTokenCount includes cachedContentTokenCount.
    const uncachedInputTokens = Math.max(0, promptTokens - cachedInputTokens);
    const outputTokens = nonNegInt(usageMetadata.candidatesTokenCount);
    const thoughtTokens = nonNegInt(usageMetadata.thoughtsTokenCount);
    const computedTotal = promptTokens + outputTokens + thoughtTokens;
    const totalTokens = Math.max(nonNegInt(usageMetadata.totalTokenCount), computedTotal);

    return {
        uncachedInputTokens,
        cachedInputTokens,
        outputTokens,
        thoughtTokens,
        totalTokens,
        cacheHit: cachedInputTokens > 0,
    };
}

export function buildFieldPrefix(feature: string, model: string): string {
    return `f:${sanitizeSegment(feature)}|m:${sanitizeSegment(model)}|`;
}

export interface MinimalRedisLike {
    pipeline(): {
        hincrby(key: string, field: string, increment: number): unknown;
        expire(key: string, seconds: number): unknown;
        hgetall(key: string): unknown;
        exec(): Promise<Array<[Error | null, unknown]> | null>;
    };
}

let sharedRedis: Redis | null = null;
let sharedRedisUrl: string | null = null;

function getSharedRedis(): Redis | null {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) return null;
    if (!sharedRedis || sharedRedisUrl !== redisUrl || sharedRedis.status === "end") {
        sharedRedis = new Redis(redisUrl, {
            maxRetriesPerRequest: 1,
            connectTimeout: 4_000,
            commandTimeout: 4_000,
        });
        sharedRedis.on?.("error", (err) => {
            console.warn("[llm-usage] Redis error:", err?.message || err);
        });
        sharedRedisUrl = redisUrl;
    }
    return sharedRedis;
}

/**
 * Records a successful Gemini LLM call's token counts into a daily Redis hash with a 30-day TTL.
 * Never throws; failures are logged and swallowed so production LLM calls are unaffected.
 */
export async function recordLlmUsage(
    input: LlmUsageRecordInput,
    redisOverride?: MinimalRedisLike,
): Promise<boolean> {
    try {
        const metrics = extractUsageMetrics(input.usageMetadata);
        if (!metrics) return false;

        const redis = redisOverride ?? getSharedRedis();
        if (!redis) return false;

        const key = formatUtcDayKey(input.now);
        const prefix = buildFieldPrefix(input.feature, input.model);
        const pipe = redis.pipeline();

        pipe.hincrby(key, `${prefix}calls`, 1);
        if (metrics.cacheHit) pipe.hincrby(key, `${prefix}cache_hits`, 1);
        if (metrics.uncachedInputTokens > 0) pipe.hincrby(key, `${prefix}uncached_in`, metrics.uncachedInputTokens);
        if (metrics.cachedInputTokens > 0) pipe.hincrby(key, `${prefix}cached_in`, metrics.cachedInputTokens);
        if (metrics.outputTokens > 0) pipe.hincrby(key, `${prefix}out`, metrics.outputTokens);
        if (metrics.thoughtTokens > 0) pipe.hincrby(key, `${prefix}thought`, metrics.thoughtTokens);
        if (metrics.totalTokens > 0) pipe.hincrby(key, `${prefix}total`, metrics.totalTokens);
        pipe.expire(key, LLM_USAGE_TTL_SECONDS);

        await pipe.exec();
        return true;
    } catch (err: any) {
        console.warn("[llm-usage] Failed to record token usage:", err?.message || err);
        return false;
    }
}

interface MutableCounts {
    calls: number;
    cacheHits: number;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
}

function emptyCounts(): MutableCounts {
    return {
        calls: 0,
        cacheHits: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        totalTokens: 0,
    };
}

function addCounts(target: MutableCounts, delta: MutableCounts): void {
    target.calls += delta.calls;
    target.cacheHits += delta.cacheHits;
    target.uncachedInputTokens += delta.uncachedInputTokens;
    target.cachedInputTokens += delta.cachedInputTokens;
    target.outputTokens += delta.outputTokens;
    target.thoughtTokens += delta.thoughtTokens;
    target.totalTokens += delta.totalTokens;
}

function finalizeBucket(c: MutableCounts): AggregatedUsageBucket {
    const totalInputTokens = c.uncachedInputTokens + c.cachedInputTokens;
    const denom = c.calls > 0 ? c.calls : 1;
    return {
        calls: c.calls,
        cacheHits: c.cacheHits,
        uncachedInputTokens: c.uncachedInputTokens,
        cachedInputTokens: c.cachedInputTokens,
        totalInputTokens,
        outputTokens: c.outputTokens,
        thoughtTokens: c.thoughtTokens,
        totalTokens: c.totalTokens,
        avgUncachedIn: c.calls > 0 ? Math.round(c.uncachedInputTokens / denom) : 0,
        avgCachedIn: c.calls > 0 ? Math.round(c.cachedInputTokens / denom) : 0,
        avgTotalIn: c.calls > 0 ? Math.round(totalInputTokens / denom) : 0,
        avgOut: c.calls > 0 ? Math.round(c.outputTokens / denom) : 0,
        avgThought: c.calls > 0 ? Math.round(c.thoughtTokens / denom) : 0,
        cacheHitRate: c.calls > 0 ? c.cacheHits / denom : 0,
        cachedTokenShare: totalInputTokens > 0 ? c.cachedInputTokens / totalInputTokens : 0,
    };
}

export function aggregateDailyHashes(
    dates: string[],
    dayHashes: Array<Record<string, string> | null | undefined>,
): LlmUsageResponse {
    const totals = emptyCounts();
    const featureTotals = new Map<string, MutableCounts>();
    const featureModelTotals = new Map<string, Map<string, MutableCounts>>();
    const modelTotals = new Map<string, MutableCounts>();
    const todayModelCalls = new Map<string, number>();
    const daily: DailyUsageSummary[] = [];

    for (let i = 0; i < dates.length; i++) {
        const date = dates[i];
        const hash = dayHashes[i] || {};
        const dayCounts = emptyCounts();
        const perPair = new Map<string, { feature: string; model: string; counts: MutableCounts }>();

        for (const [field, rawVal] of Object.entries(hash)) {
            const match = /^f:([^|]+)\|m:([^|]+)\|(.+)$/.exec(field);
            if (!match) continue;
            const [, feature, model, metric] = match;
            const value = nonNegInt(rawVal);
            if (value === 0) continue;

            const pairKey = `${feature}|${model}`;
            let entry = perPair.get(pairKey);
            if (!entry) {
                entry = { feature, model, counts: emptyCounts() };
                perPair.set(pairKey, entry);
            }

            if (metric === "calls") entry.counts.calls += value;
            else if (metric === "cache_hits") entry.counts.cacheHits += value;
            else if (metric === "uncached_in") entry.counts.uncachedInputTokens += value;
            else if (metric === "cached_in") entry.counts.cachedInputTokens += value;
            else if (metric === "out") entry.counts.outputTokens += value;
            else if (metric === "thought") entry.counts.thoughtTokens += value;
            else if (metric === "total") entry.counts.totalTokens += value;
        }

        for (const { feature, model, counts } of perPair.values()) {
            addCounts(totals, counts);
            addCounts(dayCounts, counts);

            let fCounts = featureTotals.get(feature);
            if (!fCounts) {
                fCounts = emptyCounts();
                featureTotals.set(feature, fCounts);
            }
            addCounts(fCounts, counts);

            let fmMap = featureModelTotals.get(feature);
            if (!fmMap) {
                fmMap = new Map();
                featureModelTotals.set(feature, fmMap);
            }
            let fmCounts = fmMap.get(model);
            if (!fmCounts) {
                fmCounts = emptyCounts();
                fmMap.set(model, fmCounts);
            }
            addCounts(fmCounts, counts);

            let mCounts = modelTotals.get(model);
            if (!mCounts) {
                mCounts = emptyCounts();
                modelTotals.set(model, mCounts);
            }
            addCounts(mCounts, counts);
            if (i === dates.length - 1) {
                todayModelCalls.set(model, (todayModelCalls.get(model) || 0) + counts.calls);
            }
        }

        daily.push({ date, ...finalizeBucket(dayCounts) });
    }

    const byFeature: FeatureUsageSummary[] = Array.from(featureTotals.entries())
        .map(([feature, counts]) => {
            const fmMap = featureModelTotals.get(feature) || new Map<string, MutableCounts>();
            const models = Array.from(fmMap.entries())
                .map(([model, mCounts]) => ({ model, ...finalizeBucket(mCounts) }))
                .sort((a, b) => b.totalTokens - a.totalTokens);
            return { feature, ...finalizeBucket(counts), models };
        })
        .sort((a, b) => b.totalTokens - a.totalTokens);

    const byModel: ModelUsageSummary[] = Array.from(modelTotals.entries())
        .map(([model, counts]) => ({
            model,
            todayCalls: todayModelCalls.get(model) || 0,
            ...finalizeBucket(counts),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens);

    return {
        ok: true,
        days: dates.length,
        totals: finalizeBucket(totals),
        byFeature,
        byModel,
        daily,
    };
}

export async function fetchLlmUsageSummary(
    days: number = 30,
    redisOverride?: MinimalRedisLike,
): Promise<LlmUsageResponse> {
    const safeDays = Math.min(30, Math.max(1, Math.floor(days)));
    const dates = getLastUtcDates(safeDays);
    const redis = redisOverride ?? getSharedRedis();
    if (!redis) {
        return aggregateDailyHashes(dates, dates.map(() => ({})));
    }

    const pipe = redis.pipeline();
    for (const date of dates) {
        pipe.hgetall(`${LLM_USAGE_KEY_PREFIX}${date}`);
    }
    const results = await pipe.exec();
    const hashes = dates.map((_, idx) => {
        const row = results?.[idx];
        if (!row || row[0]) return {};
        const data = row[1];
        return data && typeof data === "object" ? (data as Record<string, string>) : {};
    });

    return aggregateDailyHashes(dates, hashes);
}
