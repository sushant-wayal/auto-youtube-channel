import Redis from "ioredis";

const MIN_REQUEST_INTERVAL_MS = 21_000;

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

let redisClient: Redis | undefined;

function getRedisClient(): Redis {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error("REDIS_URL is required to enforce Gemini project request limits");
  }

  if (!redisClient) redisClient = new Redis(redisUrl);
  return redisClient;
}

/** Seconds until the next midnight Pacific (America/Los_Angeles), minimum 300s. */
export function secondsUntilNextPacificMidnight(nowMs: number = Date.now()): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, Number(p.value)]));
  const hour = Number.isFinite(parts.hour) ? parts.hour % 24 : 0;
  const minute = Number.isFinite(parts.minute) ? parts.minute : 0;
  const second = Number.isFinite(parts.second) ? parts.second : 0;
  const elapsed = hour * 3600 + minute * 60 + second;
  return Math.max(300, Math.min(86_400, 86_400 - elapsed + 120));
}

function exhaustedKey(projectId: string, model: string): string {
  return `gemini:exhausted:v1:${encodeURIComponent(projectId.trim() || "shared-default")}:${encodeURIComponent(model)}`;
}

function cooldownKey(model: string): string {
  return `gemini:cooldown:v1:${encodeURIComponent(model)}`;
}

/** Filter out models that are daily-quota exhausted (until midnight PT) or on short 503 cooldown. */
export async function filterHealthyModels(projectId: string, models: string[]): Promise<{
  healthy: string[];
  allExhausted: boolean;
}> {
  if (!process.env.REDIS_URL || models.length === 0) return { healthy: models, allExhausted: false };
  try {
    const redis = getRedisClient();
    const keys = models.flatMap((m) => [exhaustedKey(projectId, m), cooldownKey(m)]);
    const values = await redis.mget(...keys);
    const healthy: string[] = [];
    const nonExhausted: string[] = [];
    for (let i = 0; i < models.length; i++) {
      const isExhausted = Boolean(values[i * 2]);
      const isCooling = Boolean(values[i * 2 + 1]);
      if (!isExhausted) nonExhausted.push(models[i]);
      if (!isExhausted && !isCooling) healthy.push(models[i]);
    }
    if (nonExhausted.length === 0) return { healthy: [], allExhausted: true };
    // If every non-exhausted model is in short 503 cooldown, still return the non-exhausted list so caller picks one.
    return { healthy: healthy.length > 0 ? healthy : nonExhausted, allExhausted: false };
  } catch {
    return { healthy: models, allExhausted: false };
  }
}

export async function markModelExhausted(projectId: string, model: string, retryDelaySec?: number): Promise<void> {
  if (!process.env.REDIS_URL) return;
  const ttlSec = retryDelaySec && retryDelaySec > 120
    ? Math.max(300, Math.min(86_400, Math.ceil(retryDelaySec)))
    : secondsUntilNextPacificMidnight();
  await getRedisClient().set(exhaustedKey(projectId, model), "1", "EX", ttlSec).catch(() => {});
}

export async function markModelCooldown(model: string, seconds = 90): Promise<void> {
  if (!process.env.REDIS_URL) return;
  const ttlSec = Math.max(30, Math.min(300, Math.floor(seconds)));
  await getRedisClient().set(cooldownKey(model), "1", "EX", ttlSec).catch(() => {});
}

/**
 * Reserve a start time in a shared Redis queue for this Google Cloud project.
 * A 21-second interval stays below 3 requests in every rolling 60-second window.
 */
export async function waitForGeminiProjectSlot(projectId: string, maxWaitMs?: number): Promise<void> {
  const bucket = projectId.trim() || "shared-default";
  const redisKey = `gemini:request-slot:v1:${encodeURIComponent(bucket)}`;
  const waitMs = Number(await getRedisClient().eval(
    RESERVE_SLOT_SCRIPT,
    1,
    redisKey,
    String(MIN_REQUEST_INTERVAL_MS),
    maxWaitMs === undefined ? "" : String(Math.max(0, Math.floor(maxWaitMs))),
  ));

  if (waitMs < 0) {
    throw new Error(`Gemini project request slot is delayed beyond the remaining scene-generation budget (${Math.round(-waitMs)}ms)`);
  }

  if (waitMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
}
