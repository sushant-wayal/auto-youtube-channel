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

export interface LlmUsageRecordInput {
    feature: string;
    model: string;
    usageMetadata?: GeminiUsageMetadata | null;
    now?: Date;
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
 * Records a successful Gemini LLM call's token counts into a daily Redis hash with a 30-day TTL.
 * Uses a short-lived connection and disconnects immediately so GitHub Actions scripts never hang.
 * Never throws; failures are logged and swallowed so production jobs are unaffected.
 */
export async function recordLlmUsage(input: LlmUsageRecordInput): Promise<boolean> {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) return false;

    const meta = input.usageMetadata;
    if (!meta || typeof meta !== "object") return false;

    const hasAnyField =
        meta.promptTokenCount !== undefined ||
        meta.candidatesTokenCount !== undefined ||
        meta.totalTokenCount !== undefined ||
        meta.cachedContentTokenCount !== undefined ||
        meta.thoughtsTokenCount !== undefined;
    if (!hasAnyField) return false;

    const promptTokens = nonNegInt(meta.promptTokenCount);
    const cachedInputTokens = nonNegInt(meta.cachedContentTokenCount);
    // In @google/genai, promptTokenCount includes cachedContentTokenCount.
    const uncachedInputTokens = Math.max(0, promptTokens - cachedInputTokens);
    const outputTokens = nonNegInt(meta.candidatesTokenCount);
    const thoughtTokens = nonNegInt(meta.thoughtsTokenCount);
    const totalTokens = Math.max(nonNegInt(meta.totalTokenCount), promptTokens + outputTokens + thoughtTokens);

    const key = `${LLM_USAGE_KEY_PREFIX}${(input.now ?? new Date()).toISOString().slice(0, 10)}`;
    const prefix = `f:${sanitizeSegment(input.feature)}|m:${sanitizeSegment(input.model)}|`;

    let redis: Redis | null = null;
    try {
        redis = new Redis(redisUrl, {
            maxRetriesPerRequest: 1,
            connectTimeout: 4_000,
            commandTimeout: 4_000,
        });
        redis.on?.("error", () => {});

        const pipe = redis.pipeline();
        pipe.hincrby(key, `${prefix}calls`, 1);
        if (cachedInputTokens > 0) pipe.hincrby(key, `${prefix}cache_hits`, 1);
        if (uncachedInputTokens > 0) pipe.hincrby(key, `${prefix}uncached_in`, uncachedInputTokens);
        if (cachedInputTokens > 0) pipe.hincrby(key, `${prefix}cached_in`, cachedInputTokens);
        if (outputTokens > 0) pipe.hincrby(key, `${prefix}out`, outputTokens);
        if (thoughtTokens > 0) pipe.hincrby(key, `${prefix}thought`, thoughtTokens);
        if (totalTokens > 0) pipe.hincrby(key, `${prefix}total`, totalTokens);
        pipe.expire(key, LLM_USAGE_TTL_SECONDS);

        await pipe.exec();
        return true;
    } catch (err: any) {
        console.warn("[llm-usage] Failed to record token usage:", err?.message || err);
        return false;
    } finally {
        redis?.disconnect();
    }
}
