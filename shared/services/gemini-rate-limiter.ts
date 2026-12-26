import Redis from 'ioredis';
import { getModelDailyLimit } from '../config/llm-models';

const DEFAULT_MIN_INTERVAL_MS = 21_000;
const QUOTA_KEY_TTL_SEC = 48 * 60 * 60;

const RESERVE_SLOT_SCRIPT = `
local now_parts = redis.call('TIME')
local now_ms = tonumber(now_parts[1]) * 1000 + math.floor(tonumber(now_parts[2]) / 1000)
local interval_ms = tonumber(ARGV[1])
local next_allowed_ms = tonumber(redis.call('GET', KEYS[1]) or '0')
local scheduled_ms = math.max(now_ms, next_allowed_ms)
local wait_ms = math.max(0, scheduled_ms - now_ms)
local max_wait_ms = tonumber(ARGV[2])

if max_wait_ms and wait_ms > max_wait_ms then
  return -wait_ms
end

local next_slot_ms = scheduled_ms + interval_ms
local ttl_ms = math.max(interval_ms * 2, next_slot_ms - now_ms + interval_ms)

redis.call('SET', KEYS[1], next_slot_ms, 'PX', ttl_ms)
return wait_ms
`;

export class DailyQuotaExceededError extends Error {
    readonly code = 'DAILY_QUOTA_EXCEEDED';
    readonly retryable = false;
    readonly projectId: string;
    readonly model: string;

    constructor(projectId: string, model: string, message?: string) {
        super(message || `Gemini daily quota exhausted for project="${projectId}" model="${model}" (resets midnight PT). Checkpoint & pause — resume on rerun.`);
        this.name = 'DailyQuotaExceededError';
        this.projectId = projectId;
        this.model = model;
    }
}

export function isDailyQuotaError(error: unknown): boolean {
    if (error instanceof DailyQuotaExceededError) return true;
    const text = (() => {
        const msg = typeof error === 'object' && error !== null && 'message' in error
            ? String((error as { message: unknown }).message)
            : String(error);
        let extra = '';
        try { extra = JSON.stringify(error); } catch { /* circular */ }
        return `${msg} ${extra}`.toLowerCase();
    })();
    if (!/(429|resource_exhausted|quota|rate limit)/.test(text)) return false;
    return /(perday|per day|requests per day|daily|generate_content_free_tier_requests|limit:\s*0)/.test(text);
}

/** Format YYYY-MM-DD in America/Los_Angeles (matches Gemini API midnight-PT daily reset, DST-safe). */
export function formatPacificDay(now: Date = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(now);
}

export function buildDailyQuotaKey(projectId: string, model: string, now: Date = new Date()): string {
    const bucket = encodeURIComponent((projectId || 'shared-default').trim() || 'shared-default');
    const mod = encodeURIComponent((model || 'unknown').trim().toLowerCase());
    return `llm:quota:${bucket}:${mod}:${formatPacificDay(now)}`;
}

let redisClient: Redis | undefined;

function getRedisClient(): Redis {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) {
        throw new Error('REDIS_URL is required to enforce Gemini project request limits');
    }
    if (!redisClient) redisClient = new Redis(redisUrl);
    return redisClient;
}

export interface MinimalQuotaRedis {
    get(key: string): Promise<string | null>;
    incr(key: string): Promise<number>;
    set(key: string, value: string | number, mode?: 'EX', ttl?: number): Promise<unknown>;
    expire(key: string, seconds: number): Promise<number>;
}

/** Atomically check & increment daily quota ledger for project+model before making a call. */
export async function checkAndReserveDailyQuota(
    projectId: string,
    model: string,
    opts?: { redis?: MinimalQuotaRedis; now?: Date; limitOverride?: number }
): Promise<{ used: number; limit: number; key: string }> {
    const limit = opts?.limitOverride ?? getModelDailyLimit(model);
    const key = buildDailyQuotaKey(projectId, model, opts?.now);
    const redis = opts?.redis ?? (process.env.REDIS_URL ? getRedisClient() : null);
    if (!redis) return { used: 0, limit, key };

    const current = Number((await redis.get(key)) || '0');
    if (current >= limit) {
        throw new DailyQuotaExceededError(projectId, model);
    }
    const used = Number(await redis.incr(key));
    await redis.expire(key, QUOTA_KEY_TTL_SEC);
    if (used > limit) {
        throw new DailyQuotaExceededError(projectId, model);
    }
    return { used, limit, key };
}

/** Pin the daily quota ledger at limit when Google returns a daily-quota 429. */
export async function markDailyQuotaExhausted(
    projectId: string,
    model: string,
    opts?: { redis?: MinimalQuotaRedis; now?: Date }
): Promise<void> {
    const redis = opts?.redis ?? (process.env.REDIS_URL ? getRedisClient() : null);
    if (!redis) return;
    const limit = getModelDailyLimit(model);
    const key = buildDailyQuotaKey(projectId, model, opts?.now);
    await redis.set(key, limit, 'EX', QUOTA_KEY_TTL_SEC);
}

/**
 * Reserve a start time in a shared Redis queue for this Google Cloud project.
 * Default 21s spacing keeps Flash safely under 3 RPM (well inside 5 RPM free limit).
 */
export async function waitForGeminiProjectSlot(projectId: string, maxWaitMs?: number): Promise<void> {
    const bucket = projectId.trim() || 'shared-default';
    const intervalMs = Number(process.env.GEMINI_MIN_INTERVAL_MS || DEFAULT_MIN_INTERVAL_MS) || DEFAULT_MIN_INTERVAL_MS;
    const redisKey = `gemini:request-slot:v1:${encodeURIComponent(bucket)}`;
    const waitMs = Number(await getRedisClient().eval(
        RESERVE_SLOT_SCRIPT,
        1,
        redisKey,
        String(intervalMs),
        maxWaitMs === undefined ? '' : String(Math.max(0, Math.floor(maxWaitMs))),
    ));

    if (waitMs < 0) {
        throw new Error(`Gemini project request slot is delayed beyond the remaining scene-generation budget (${Math.round(-waitMs)}ms)`);
    }

    if (waitMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    }
}
