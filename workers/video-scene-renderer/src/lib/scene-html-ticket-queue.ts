import { randomUUID } from "crypto";
import Redis from "ioredis";

const QUEUE_KEY = "scene-html:ticket-queue:v2";
const SEQUENCE_KEY = "scene-html:ticket-sequence:v2";
const ACTIVE_SET_KEY = "scene-html:ticket-active-set:v3";
const HEARTBEAT_PREFIX = "scene-html:ticket-heartbeat:v2:";
// Longer than the Vercel route's 300-second hard limit. Healthy workers renew
// this lease; the longer expiry gives crashed workers a safe recovery window.
const LEASE_MS = 330_000;
const HEARTBEAT_MS = 30_000;
const POLL_INTERVAL_MS = 10_000;
const WAIT_HEARTBEAT_MS = 60_000;
// Allow 2 concurrent in-flight Vercel calls by default; waitForGeminiProjectSlot
// still paces every actual Gemini call by 21s globally per project.
const DEFAULT_MAX_CONCURRENCY = 2;

const ENQUEUE_SCRIPT = `
local sequence = redis.call('INCR', KEYS[1])
redis.call('ZADD', KEYS[2], sequence, ARGV[1])
redis.call('SET', KEYS[3], 'queued', 'PX', ARGV[2])
return sequence
`;

const ACQUIRE_SCRIPT = `
local now_parts = redis.call('TIME')
local now_ms = tonumber(now_parts[1]) * 1000 + math.floor(tonumber(now_parts[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now_ms)

local active_count = redis.call('ZCARD', KEYS[2])
local max_concurrency = tonumber(ARGV[4])
if active_count >= max_concurrency then return 0 end

local head = redis.call('ZRANGE', KEYS[1], 0, 0)[1]
while head do
  local heartbeatKey = ARGV[2] .. head
  if redis.call('EXISTS', heartbeatKey) == 1 then break end
  redis.call('ZREM', KEYS[1], head)
  head = redis.call('ZRANGE', KEYS[1], 0, 0)[1]
end

if head ~= ARGV[1] then return 0 end
local lease_ms = tonumber(ARGV[3])
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[2], now_ms + lease_ms, ARGV[1])
redis.call('PEXPIRE', KEYS[2], lease_ms * 2)
redis.call('SET', KEYS[3], 'active', 'PX', lease_ms)
return 1
`;

const HEARTBEAT_SCRIPT = `
local renewed = 0
local lease_ms = tonumber(ARGV[2])
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  local now_parts = redis.call('TIME')
  local now_ms = tonumber(now_parts[1]) * 1000 + math.floor(tonumber(now_parts[2]) / 1000)
  redis.call('ZADD', KEYS[1], now_ms + lease_ms, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], lease_ms * 2)
  redis.call('PEXPIRE', KEYS[2], lease_ms)
  renewed = 1
elseif redis.call('EXISTS', KEYS[2]) == 1 then
  redis.call('PEXPIRE', KEYS[2], lease_ms)
  renewed = 1
end
return renewed
`;

const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('DEL', KEYS[3])
return 1
`;

const CANCEL_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2])
return 1
`;

function resolveMaxConcurrency(): number {
  const parsed = Number(process.env.SCENE_HTML_MAX_CONCURRENCY);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_CONCURRENCY;
  return Math.max(1, Math.min(4, Math.floor(parsed)));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Queue complete scene-generation requests in the long-running renderer.
 * Allows bounded concurrency (default 2) while preserving FIFO order and the
 * separate per-Gemini-call project slot limiter.
 */
export async function acquireSceneHtmlTicket(label: string): Promise<() => Promise<void>> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error("REDIS_URL is required for AI scene ticket management");

  const redis = new Redis(redisUrl);
  const ticket = randomUUID();
  const heartbeatKey = `${HEARTBEAT_PREFIX}${ticket}`;
  const maxConcurrency = resolveMaxConcurrency();
  let acquired = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  try {
    const position = await redis.eval(
      ENQUEUE_SCRIPT,
      3,
      SEQUENCE_KEY,
      QUEUE_KEY,
      heartbeatKey,
      ticket,
      String(LEASE_MS),
    );
    console.error(`[SceneQueue] Ticket ${ticket} queued for ${label} (sequence ${position}, maxConcurrency=${maxConcurrency}).`);

    let lastHeartbeatAt = Date.now();
    while (!acquired) {
      const result = await redis.eval(
        ACQUIRE_SCRIPT,
        3,
        QUEUE_KEY,
        ACTIVE_SET_KEY,
        heartbeatKey,
        ticket,
        HEARTBEAT_PREFIX,
        String(LEASE_MS),
        String(maxConcurrency),
      );
      acquired = Number(result) === 1;
      if (acquired) break;

      if (Date.now() - lastHeartbeatAt >= WAIT_HEARTBEAT_MS) {
        await redis.eval(
          HEARTBEAT_SCRIPT,
          2,
          ACTIVE_SET_KEY,
          heartbeatKey,
          ticket,
          String(LEASE_MS),
        );
        lastHeartbeatAt = Date.now();
      }
      await delay(POLL_INTERVAL_MS);
    }

    console.error(`[SceneQueue] Ticket ${ticket} acquired for ${label}.`);
    heartbeatTimer = setInterval(() => {
      void redis.eval(
        HEARTBEAT_SCRIPT,
        2,
        ACTIVE_SET_KEY,
        heartbeatKey,
        ticket,
        String(LEASE_MS),
      ).catch((error) => console.error(`[SceneQueue] Ticket ${ticket} heartbeat failed:`, error));
    }, HEARTBEAT_MS);

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      try {
        await redis.eval(RELEASE_SCRIPT, 3, QUEUE_KEY, ACTIVE_SET_KEY, heartbeatKey, ticket);
        console.error(`[SceneQueue] Ticket ${ticket} released for ${label}.`);
      } finally {
        await redis.quit();
      }
    };
  } catch (error) {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    try {
      if (acquired) {
        await redis.eval(RELEASE_SCRIPT, 3, QUEUE_KEY, ACTIVE_SET_KEY, heartbeatKey, ticket);
      } else {
        await redis.eval(CANCEL_SCRIPT, 2, QUEUE_KEY, heartbeatKey, ticket);
      }
    } catch (cleanupError) {
      console.error(`[SceneQueue] Ticket ${ticket} cleanup failed:`, cleanupError);
    }
    await redis.quit();
    throw error;
  }
}
