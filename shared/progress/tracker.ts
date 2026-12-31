import crypto from 'crypto';
import Redis from 'ioredis';
import {
    CheckpointEntry,
    MeasurabilityKind,
    ShortProgressRecord,
    StageErrorInfo,
    StageId,
    StageProgressRecord,
    StageStatus,
    SubstepProgress,
    UnitProgress,
} from './types';

export const PIPELINE_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const METRICS_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const LIVE_UPDATE_MIN_PCT_DELTA = 1;
const LIVE_UPDATE_MIN_INTERVAL_MS = 30_000;
const LIVE_UPDATE_HEARTBEAT_NUDGE_MS = 60_000;

export function runMetaKey(runId: string): string {
    return `pipeline:run:${runId}:meta`;
}
export function runStagesKey(runId: string): string {
    return `pipeline:run:${runId}:stages`;
}
export function runShortsKey(runId: string): string {
    return `pipeline:run:${runId}:shorts`;
}
export function runCheckpointKey(runId: string, scope: string): string {
    return `pipeline:run:${runId}:checkpoints:${scope}`;
}
export function runSceneUrlsKey(runId: string): string {
    return `pipeline:run:${runId}:scene_urls`;
}
export function runVoiceoverUrlsKey(runId: string): string {
    return `pipeline:run:${runId}:voiceover_urls`;
}
export function metricDurationsKey(metricKey: string): string {
    return `pipeline:metrics:durations:${metricKey}`;
}

export function hashText(value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function existingHasEstimate(input: StageUpdateInput): boolean {
    return Boolean(
        input.measurability !== 'unpredictable' &&
        input.phaseStartedAt &&
        input.expectedPhaseDurationMs &&
        input.activeUnitSpanPct &&
        input.activeUnitSpanPct > 0
    );
}

/**
 * Atomic stage update guarded by (attempt, seq) so stale retries or out-of-order
 * writes cannot regress verified progress or overwrite a newer attempt.
 */
const UPDATE_STAGE_LUA = `
local stagesKey = KEYS[1]
local field = ARGV[1]
local incomingRaw = ARGV[2]
local ttl = tonumber(ARGV[3])

local incoming = cjson.decode(incomingRaw)
local existingRaw = redis.call('HGET', stagesKey, field)

if existingRaw then
    local ok, existing = pcall(cjson.decode, existingRaw)
    if ok and existing then
        local exAttempt = tonumber(existing.attempt) or 0
        local inAttempt = tonumber(incoming.attempt) or 0
        local exSeq = tonumber(existing.seq) or 0
        local inSeq = tonumber(incoming.seq) or 0

        if inAttempt < exAttempt then
            return 'STALE_ATTEMPT'
        end
        if inAttempt == exAttempt and inSeq <= exSeq then
            return 'STALE_SEQ'
        end

        -- Preserve monotonic verified progress & completed units across retries/attempts
        local exVerified = tonumber(existing.verifiedPct) or 0
        local inVerified = tonumber(incoming.verifiedPct) or 0
        if inVerified < exVerified then
            incoming.verifiedPct = exVerified
        end

        local exCompleted = tonumber(existing.completedUnits) or 0
        local inCompleted = tonumber(incoming.completedUnits) or 0
        if inCompleted < exCompleted then
            incoming.completedUnits = exCompleted
        end

        if not incoming.startedAt and existing.startedAt then
            incoming.startedAt = existing.startedAt
        end
    end
end

redis.call('HSET', stagesKey, field, cjson.encode(incoming))
redis.call('EXPIRE', stagesKey, ttl)
return 'OK'
`;

/**
 * Atomic per-unit merge for parallel matrix jobs (voiceover/render) so sibling
 * runners never clobber each other's unit progress inside pipeline:run:{runId}:stages.
 */
const UPDATE_STAGE_UNIT_LUA = `
local stagesKey = KEYS[1]
local field = ARGV[1]
local unitRaw = ARGV[2]
local metaRaw = ARGV[3]
local ttl = tonumber(ARGV[4])

local unit = cjson.decode(unitRaw)
local meta = cjson.decode(metaRaw)
local existingRaw = redis.call('HGET', stagesKey, field)
local stage = nil

if existingRaw then
    local ok, decoded = pcall(cjson.decode, existingRaw)
    if ok and decoded then
        stage = decoded
    end
end

if stage then
    local exAttempt = tonumber(stage.attempt) or 0
    local inAttempt = tonumber(meta.attempt) or 0
    if inAttempt < exAttempt then
        return 'STALE_ATTEMPT'
    end
    if inAttempt > exAttempt then
        -- Preserve completed sibling units across reruns instead of resetting progress to 0/N.
        stage.attempt = inAttempt
        stage.error = nil
    end
end

if stage and stage.status == 'success' then
    return 'ALREADY_COMPLETE'
end

if not stage then
    stage = {
        stageId = field,
        runId = meta.runId,
        attempt = meta.attempt,
        seq = meta.seq,
        status = 'running',
        measurability = meta.measurability,
        verifiedPct = 0,
        completedUnits = 0,
        totalUnits = meta.totalUnits,
        currentPhase = unit.phase or 'running',
        currentActivity = meta.activityPrefix .. ' 0/' .. tostring(meta.totalUnits) .. ' done',
        provider = meta.provider,
        units = {},
        heartbeatAt = meta.nowIso,
        staleAfterMs = 180000,
        startedAt = meta.nowIso,
        updatedAt = meta.nowIso
    }
end

local units = stage.units or {}
local foundIdx = nil
for i, u in ipairs(units) do
    if tonumber(u.index) == tonumber(unit.index) then
        foundIdx = i
        break
    end
end

if foundIdx then
    local prev = units[foundIdx]
    local prevPct = tonumber(prev.verifiedPct) or 0
    local nextPct = tonumber(unit.verifiedPct) or 0
    if prev.status == 'success' then
        unit.status = 'success'
        unit.verifiedPct = 100
    elseif unit.status == 'failure' then
        -- Failed units contribute 0% so crashed partial work never inflates stage progress.
        unit.verifiedPct = 0
    elseif prev.status ~= 'failure' and nextPct < prevPct then
        unit.verifiedPct = prevPct
    end
    if (not unit.url or unit.url == '') and prev.url then
        unit.url = prev.url
    end
    units[foundIdx] = unit
else
    if unit.status == 'failure' then
        unit.verifiedPct = 0
    end
    table.insert(units, unit)
end

table.sort(units, function(a, b)
    return (tonumber(a.index) or 0) < (tonumber(b.index) or 0)
end)

local totalUnits = math.max(1, tonumber(meta.totalUnits) or tonumber(stage.totalUnits) or #units)
local seenCount = #units
local completed = 0
local failed = 0
local pctSum = 0
local anyRunning = false
for _, u in ipairs(units) do
    if u.status == 'success' then
        completed = completed + 1
        pctSum = pctSum + 100
    elseif u.status == 'failure' then
        failed = failed + 1
    elseif u.status == 'running' or u.status == 'retrying' then
        anyRunning = true
        pctSum = pctSum + math.max(0, math.min(100, tonumber(u.verifiedPct) or 0))
    end
end

local nextVerified = math.floor((pctSum / totalUnits) * 100 + 0.5) / 100
if nextVerified > 100 then nextVerified = 100 end
if completed < (tonumber(stage.completedUnits) or 0) then
    completed = tonumber(stage.completedUnits) or 0
end

local nextSeq = math.max(tonumber(meta.seq) or 0, (tonumber(stage.seq) or 0) + 1)
stage.seq = nextSeq
stage.units = units
stage.totalUnits = totalUnits
stage.completedUnits = completed
stage.verifiedPct = nextVerified
stage.currentPhase = unit.phase or stage.currentPhase or 'running'
-- Keep the stage 'running' while any sibling unit is still active OR hasn't reported yet (e.g. still installing deps).
local stillWaitingForSiblings = seenCount < totalUnits
if anyRunning or (failed > 0 and stillWaitingForSiblings) then
    stage.status = 'running'
    if failed > 0 then
        stage.currentActivity = meta.activityPrefix .. ' ' .. tostring(completed) .. '/' .. tostring(totalUnits) .. ' done, ' .. tostring(failed) .. ' failed (' .. tostring(math.floor(nextVerified + 0.5)) .. '%)'
    else
        stage.currentActivity = meta.activityPrefix .. ' ' .. tostring(completed) .. '/' .. tostring(totalUnits) .. ' done (' .. tostring(math.floor(nextVerified + 0.5)) .. '%)'
    end
elseif failed > 0 then
    stage.status = 'failure'
    stage.currentActivity = meta.activityPrefix .. ' ' .. tostring(completed) .. '/' .. tostring(totalUnits) .. ' done, ' .. tostring(failed) .. ' failed'
    if meta.error then stage.error = meta.error end
else
    stage.status = 'running'
    stage.currentActivity = meta.activityPrefix .. ' ' .. tostring(completed) .. '/' .. tostring(totalUnits) .. ' done (' .. tostring(math.floor(nextVerified + 0.5)) .. '%)'
end
if meta.provider then stage.provider = meta.provider end
stage.heartbeatAt = meta.nowIso
stage.updatedAt = meta.nowIso

redis.call('HSET', stagesKey, field, cjson.encode(stage))
redis.call('EXPIRE', stagesKey, ttl)
return cjson.encode({ status = stage.status, verifiedPct = stage.verifiedPct, phase = stage.currentPhase })
`;

function mergeStageUnitFallback(
    existing: StageProgressRecord | null,
    stageId: StageId,
    totalUnits: number,
    unit: UnitProgress,
    meta: {
        runId: string;
        attempt: number;
        seq: number;
        measurability: MeasurabilityKind;
        activityPrefix: string;
        provider?: string;
        nowIso: string;
        error?: StageErrorInfo;
    }
): StageProgressRecord | null {
    let stage = existing;
    if (stage) {
        if (meta.attempt < stage.attempt) return null;
        if (meta.attempt > stage.attempt) {
            stage = { ...stage, attempt: meta.attempt, error: undefined };
        }
    }
    if (stage?.status === 'success') return null;

    const units = stage?.units ? stage.units.map(u => ({ ...u })) : [];
    const safeUnit: UnitProgress = {
        ...unit,
        verifiedPct: Math.max(0, Math.min(100, unit.verifiedPct)),
    };
    const foundIdx = units.findIndex(u => u.index === safeUnit.index);
    if (foundIdx >= 0) {
        const prev = units[foundIdx];
        if (prev.status === 'success') {
            safeUnit.status = 'success';
            safeUnit.verifiedPct = 100;
        } else if (safeUnit.status === 'failure') {
            safeUnit.verifiedPct = 0;
        } else if (prev.status !== 'failure' && safeUnit.verifiedPct < prev.verifiedPct) {
            safeUnit.verifiedPct = prev.verifiedPct;
        }
        if (!safeUnit.url && prev.url) safeUnit.url = prev.url;
        units[foundIdx] = safeUnit;
    } else {
        if (safeUnit.status === 'failure') safeUnit.verifiedPct = 0;
        units.push(safeUnit);
    }
    units.sort((a, b) => a.index - b.index);

    const safeTotal = Math.max(1, totalUnits || stage?.totalUnits || units.length);
    const completed = Math.max(
        stage?.completedUnits ?? 0,
        units.filter(u => u.status === 'success').length
    );
    const pctSum = units.reduce((s, u) => {
        if (u.status === 'success') return s + 100;
        if (u.status === 'running' || u.status === 'retrying') return s + Math.max(0, Math.min(100, u.verifiedPct));
        return s;
    }, 0);
    const verifiedPct = Math.min(100, Math.round((pctSum / safeTotal) * 100) / 100);
    const failed = units.filter(u => u.status === 'failure').length;
    const anyRunning = units.some(u => u.status === 'running' || u.status === 'retrying');
    const stillWaitingForSiblings = units.length < safeTotal;
    const status: StageStatus = !anyRunning && !stillWaitingForSiblings && failed > 0 ? 'failure' : 'running';

    return {
        stageId,
        runId: meta.runId,
        attempt: meta.attempt,
        seq: Math.max(meta.seq, (stage?.seq ?? 0) + 1),
        status,
        measurability: meta.measurability,
        verifiedPct,
        completedUnits: completed,
        totalUnits: safeTotal,
        currentPhase: safeUnit.phase || stage?.currentPhase || 'running',
        currentActivity:
            status === 'failure'
                ? `${meta.activityPrefix} ${completed}/${safeTotal} done, ${failed} failed`
                : failed > 0
                    ? `${meta.activityPrefix} ${completed}/${safeTotal} done, ${failed} failed (${Math.round(verifiedPct)}%)`
                    : `${meta.activityPrefix} ${completed}/${safeTotal} done (${Math.round(verifiedPct)}%)`,
        provider: meta.provider || stage?.provider,
        units,
        heartbeatAt: meta.nowIso,
        staleAfterMs: stage?.staleAfterMs ?? 180_000,
        startedAt: stage?.startedAt ?? meta.nowIso,
        updatedAt: meta.nowIso,
        error: safeUnit.status === 'failure' ? meta.error : stage?.error,
    };
}

/**
 * Atomic short update keyed by shortIndex inside pipeline:run:{runId}:shorts hash.
 */
const UPDATE_SHORT_LUA = `
local shortsKey = KEYS[1]
local field = ARGV[1]
local incomingRaw = ARGV[2]
local ttl = tonumber(ARGV[3])

local incoming = cjson.decode(incomingRaw)
local existingRaw = redis.call('HGET', shortsKey, field)

if existingRaw then
    local ok, existing = pcall(cjson.decode, existingRaw)
    if ok and existing then
        local exAttempt = tonumber(existing.attempt) or 0
        local inAttempt = tonumber(incoming.attempt) or 0
        local exSeq = tonumber(existing.seq) or 0
        local inSeq = tonumber(incoming.seq) or 0

        if inAttempt < exAttempt then
            return 'STALE_ATTEMPT'
        end
        if inAttempt == exAttempt and inSeq <= exSeq then
            return 'STALE_SEQ'
        end

        local exVerified = tonumber(existing.verifiedPct) or 0
        local inVerified = tonumber(incoming.verifiedPct) or 0
        if inVerified < exVerified then
            incoming.verifiedPct = exVerified
        end
        if not incoming.startedAt and existing.startedAt then
            incoming.startedAt = existing.startedAt
        end
        if (not incoming.youtubeId or incoming.youtubeId == '') and existing.youtubeId then
            incoming.youtubeId = existing.youtubeId
        end
        if (not incoming.videoUrl or incoming.videoUrl == '') and existing.videoUrl then
            incoming.videoUrl = existing.videoUrl
        end
    end
end

redis.call('HSET', shortsKey, field, cjson.encode(incoming))
redis.call('EXPIRE', shortsKey, ttl)
return 'OK'
`;

/**
 * Compute trimmed median (dropping top/bottom 10% when sample count >= 5)
 * so outlier API stalls don't skew future time estimates.
 */
export function computeTrimmedMedianMs(samples: number[], fallbackMs: number): number {
    const valid = samples.filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    if (valid.length === 0) return fallbackMs;
    const trim = valid.length >= 5 ? Math.floor(valid.length * 0.1) : 0;
    const trimmed = valid.slice(trim, valid.length - trim);
    const mid = Math.floor(trimmed.length / 2);
    if (trimmed.length % 2 === 1) return trimmed[mid];
    return Math.round((trimmed[mid - 1] + trimmed[mid]) / 2);
}

export interface StageUpdateInput {
    status: StageStatus;
    measurability: MeasurabilityKind;
    verifiedPct: number;
    activeUnitBasePct?: number;
    activeUnitSpanPct?: number;
    phaseStartedAt?: string;
    expectedPhaseDurationMs?: number;
    completedUnits: number;
    totalUnits: number;
    currentPhase?: string;
    currentActivity: string;
    provider?: string;
    fallbackUsed?: boolean;
    restoredFromCheckpointCount?: number;
    units?: UnitProgress[];
    substeps?: SubstepProgress[];
    staleAfterMs?: number;
    startedAt?: string;
    completedAt?: string;
    error?: StageErrorInfo;
}

export interface ShortUpdateInput {
    shortIndex: number;
    shortId: string;
    status: StageStatus;
    verifiedPct: number;
    activeUnitBasePct?: number;
    activeUnitSpanPct?: number;
    phaseStartedAt?: string;
    expectedPhaseDurationMs?: number;
    currentPhase?: string;
    currentActivity: string;
    provider?: string;
    fallbackUsed?: boolean;
    substeps?: SubstepProgress[];
    staleAfterMs?: number;
    startedAt?: string;
    completedAt?: string;
    youtubeId?: string;
    videoUrl?: string;
    scheduledPublishTime?: string;
    rank?: number;
    caption?: string;
    hook?: string;
    error?: string;
    errorRetryable?: boolean;
}

export function resolveRunContext(): { runId: string; attempt: number } {
    const runId = (process.env.GITHUB_RUN_ID || process.env.PIPELINE_RUN_ID || '').trim() || `local-${Date.now()}`;
    const attemptParsed = parseInt(process.env.GITHUB_RUN_ATTEMPT || process.env.PIPELINE_ATTEMPT || '1', 10);
    const attempt = Number.isFinite(attemptParsed) && attemptParsed > 0 ? attemptParsed : 1;
    return { runId, attempt };
}

export class PipelineProgressTracker {
    private redis: Redis;
    private ownsClient: boolean;
    public readonly runId: string;
    public readonly attempt: number;
    private stageSeq = new Map<string, number>();
    private shortSeq = new Map<number, number>();
    private lastFlushAt = new Map<string, number>();
    private heartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
    private lastLiveNotifyAt = 0;
    private lastLiveNotifyMeta = new Map<string, { status: StageStatus; phase?: string; pct: number }>();

    constructor(options?: { redis?: Redis; runId?: string; attempt?: number }) {
        if (options?.redis) {
            this.redis = options.redis;
            this.ownsClient = false;
        } else {
            if (!process.env.REDIS_URL) {
                throw new Error('REDIS_URL is required for PipelineProgressTracker');
            }
            this.redis = new Redis(process.env.REDIS_URL, {
                connectTimeout: 10_000,
                maxRetriesPerRequest: 2,
            });
            this.ownsClient = true;
        }
        const ctx = resolveRunContext();
        this.runId = options?.runId || ctx.runId;
        this.attempt = options?.attempt || ctx.attempt;
    }

    private nextStageSeq(stageId: StageId): number {
        const next = Math.max(Date.now(), (this.stageSeq.get(stageId) ?? 0) + 1);
        this.stageSeq.set(stageId, next);
        return next;
    }

    private nextShortSeq(shortIndex: number): number {
        const next = Math.max(Date.now(), (this.shortSeq.get(shortIndex) ?? 0) + 1);
        this.shortSeq.set(shortIndex, next);
        return next;
    }

    /**
     * Best-effort, Redis-minimal webhook to /api/pipeline-live-update.
     * Gated in memory (0 extra Redis commands) so heartbeats and tiny % ticks never hit the backend.
     */
    private notifyLiveUpdate(options?: {
        key?: string;
        status?: StageStatus;
        phase?: string;
        pct?: number;
        force?: boolean;
        allowHeartbeatNudge?: boolean;
    }): void {
        const domain = (process.env.WEBSITE_DOMAIN || '').trim().replace(/\/+$/, '');
        const secret = (process.env.PIPELINE_WEBHOOK_SECRET || '').trim();
        if (!domain || !secret || typeof fetch !== 'function') return;

        const nowMs = Date.now();
        const key = options?.key || '__run__';
        const prev = this.lastLiveNotifyMeta.get(key);
        const status = options?.status;
        const phase = options?.phase;
        const pct = typeof options?.pct === 'number' ? Math.round(options.pct) : 0;

        let shouldForce = Boolean(options?.force);
        if (!shouldForce && options?.allowHeartbeatNudge) {
            if (nowMs - this.lastLiveNotifyAt < LIVE_UPDATE_HEARTBEAT_NUDGE_MS) {
                return;
            }
        } else if (!shouldForce && status) {
            const isStatusTransition = !prev || prev.status !== status;
            if (isStatusTransition) {
                // Only force-bypass backend throttle on terminal/top-level stage transitions;
                // parallel short/unit sub-phases let the backend decide from aggregated overall %.
                shouldForce = !key.startsWith('short:') || status === 'failure' || status === 'cancelled';
            } else {
                const pctDelta = Math.abs(pct - prev.pct);
                if (pctDelta < LIVE_UPDATE_MIN_PCT_DELTA || nowMs - this.lastLiveNotifyAt < LIVE_UPDATE_MIN_INTERVAL_MS) {
                    return;
                }
            }
        }

        if (status) {
            this.lastLiveNotifyMeta.set(key, { status, phase, pct });
        }
        this.lastLiveNotifyAt = nowMs;

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        timeout.unref?.();

        void fetch(`${domain}/api/pipeline-live-update`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${secret}`,
            },
            body: JSON.stringify({ runId: this.runId, force: shouldForce }),
            signal: controller.signal,
        })
            .catch(() => {})
            .finally(() => clearTimeout(timeout));
    }

    /**
     * Idempotently initialize a run record without wiping keys with KEYS *.
     * Sets pipeline:active_run_id only if not already set to this runId (or forces on new run).
     */
    async initRun(fields: {
        videoId: string;
        videoTitle?: string;
        voiceoverProvider?: string;
        sceneRenderMethod?: string;
    }): Promise<void> {
        const now = new Date().toISOString();
        const meta: Record<string, string> = {
            runId: this.runId,
            attempt: String(this.attempt),
            videoId: fields.videoId,
            videoTitle: fields.videoTitle || fields.videoId,
            overallStatus: 'running',
            ranAt: now,
            updatedAt: now,
        };
        if (fields.voiceoverProvider) meta.voiceoverProvider = fields.voiceoverProvider;
        if (fields.sceneRenderMethod) meta.sceneRenderMethod = fields.sceneRenderMethod;

        const multi = this.redis.multi();
        multi.set('pipeline:active_run_id', this.runId, 'EX', PIPELINE_TTL_SECONDS);
        multi.hset(runMetaKey(this.runId), meta);
        multi.expire(runMetaKey(this.runId), PIPELINE_TTL_SECONDS);

        // Legacy projection for external readers (cleanup-cloudinary, Jarvis)
        // Clear old metadata keys first so previous runs' videoUrl/youtubeId/thumbnailUrl never leak into the new run
        multi.del(
            'pipeline:status:metadata',
            'pipeline:thumbnail:ab_test',
            'pipeline:status:jobs',
            'pipeline:status:sceneUrls',
            'pipeline:status:voiceoverUrls',
            'pipeline:status:ideasAdded',
            'pipeline:status:thumbnail_variations'
        );
        multi.set('pipeline:status:overall', 'running', 'EX', PIPELINE_TTL_SECONDS);
        multi.hset('pipeline:status:metadata', {
            videoId: fields.videoId,
            videoTitle: fields.videoTitle || fields.videoId,
            ranAt: now,
            runId: this.runId,
            attempt: String(this.attempt),
        });
        multi.expire('pipeline:status:metadata', PIPELINE_TTL_SECONDS);
        await multi.exec();
        this.notifyLiveUpdate({ key: '__run__', status: 'running', pct: 0, force: true });
    }

    async setRunMeta(fields: Record<string, string>): Promise<void> {
        const now = new Date().toISOString();
        const multi = this.redis.multi();
        multi.hset(runMetaKey(this.runId), { ...fields, updatedAt: now, runId: this.runId, attempt: String(this.attempt) });
        multi.expire(runMetaKey(this.runId), PIPELINE_TTL_SECONDS);
        multi.hset('pipeline:status:metadata', fields);
        multi.expire('pipeline:status:metadata', PIPELINE_TTL_SECONDS);
        await multi.exec();
        this.notifyLiveUpdate({ key: '__run__', status: 'running', pct: 0, force: true });
    }

    async getStageRecord(stageId: StageId): Promise<StageProgressRecord | null> {
        const raw = await this.redis.hget(runStagesKey(this.runId), stageId);
        if (!raw) return null;
        try {
            return JSON.parse(raw) as StageProgressRecord;
        } catch {
            return null;
        }
    }

    async updateStage(
        stageId: StageId,
        input: StageUpdateInput,
        options?: { throttleKey?: string; minIntervalMs?: number; force?: boolean }
    ): Promise<void> {
        const throttleKey = options?.throttleKey || stageId;
        const minIntervalMs = options?.minIntervalMs ?? 0;
        const nowMs = Date.now();
        if (!options?.force && minIntervalMs > 0) {
            const prev = this.lastFlushAt.get(throttleKey) ?? 0;
            if (nowMs - prev < minIntervalMs) return;
        }
        this.lastFlushAt.set(throttleKey, nowMs);

        const nowIso = new Date(nowMs).toISOString();
        const record: StageProgressRecord = {
            stageId,
            runId: this.runId,
            attempt: this.attempt,
            seq: this.nextStageSeq(stageId),
            status: input.status,
            measurability: input.measurability,
            verifiedPct: Math.max(0, Math.min(100, Math.round(input.verifiedPct * 100) / 100)),
            activeUnitBasePct: input.activeUnitBasePct,
            activeUnitSpanPct: input.activeUnitSpanPct,
            phaseStartedAt: input.phaseStartedAt,
            expectedPhaseDurationMs: input.expectedPhaseDurationMs,
            completedUnits: Math.max(0, input.completedUnits),
            totalUnits: Math.max(0, input.totalUnits),
            currentPhase: input.currentPhase,
            currentActivity: input.currentActivity,
            provider: input.provider,
            fallbackUsed: input.fallbackUsed,
            restoredFromCheckpointCount: input.restoredFromCheckpointCount,
            units: input.units,
            substeps: input.substeps,
            heartbeatAt: nowIso,
            staleAfterMs: input.staleAfterMs ?? 180_000,
            startedAt: input.startedAt ?? (input.status === 'running' ? nowIso : undefined),
            completedAt: input.completedAt ?? (['success', 'failure', 'skipped', 'cancelled'].includes(input.status) ? nowIso : undefined),
            updatedAt: nowIso,
            error: input.error,
        };

        try {
            await this.redis.eval(
                UPDATE_STAGE_LUA,
                1,
                runStagesKey(this.runId),
                stageId,
                JSON.stringify(record),
                String(PIPELINE_TTL_SECONDS)
            );
        } catch {
            // Fallback for mock Redis clients that don't implement cjson in Lua
            await this.redis.hset(runStagesKey(this.runId), stageId, JSON.stringify(record));
            await this.redis.expire(runStagesKey(this.runId), PIPELINE_TTL_SECONDS);
        }

        // Mirror discrete status transitions to legacy pipeline:status:jobs hash
        if (stageId !== 'pipelineSettings') {
            const legacyStatus =
                input.status === 'retrying'
                    ? 'running'
                    : input.status === 'blocked' || input.status === 'pending'
                        ? null
                        : input.status;
            if (legacyStatus) {
                await this.redis.hset('pipeline:status:jobs', stageId, legacyStatus);
                await this.redis.expire('pipeline:status:jobs', PIPELINE_TTL_SECONDS);
            }
            if (!options?.throttleKey?.startsWith('heartbeat:')) {
                this.notifyLiveUpdate({
                    key: `stage:${stageId}`,
                    status: input.status,
                    phase: input.currentPhase,
                    pct: record.verifiedPct,
                });
            } else if (existingHasEstimate(input)) {
                // Nudge Live Update during silent blocking phases so estimated progress advances on Android
                this.notifyLiveUpdate({
                    key: `stage:${stageId}`,
                    status: input.status,
                    phase: input.currentPhase,
                    pct: record.verifiedPct,
                    allowHeartbeatNudge: true,
                });
            }
        }
    }

    async updateStageUnit(
        stageId: StageId,
        totalUnits: number,
        unit: UnitProgress,
        options?: {
            measurability?: MeasurabilityKind;
            activityPrefix?: string;
            provider?: string;
            error?: StageErrorInfo;
            throttleKey?: string;
            minIntervalMs?: number;
            force?: boolean;
        }
    ): Promise<void> {
        const throttleKey = options?.throttleKey || `${stageId}:unit:${unit.index}`;
        const minIntervalMs = options?.minIntervalMs ?? 0;
        const nowMs = Date.now();
        if (!options?.force && minIntervalMs > 0) {
            const prev = this.lastFlushAt.get(throttleKey) ?? 0;
            if (nowMs - prev < minIntervalMs) return;
        }
        this.lastFlushAt.set(throttleKey, nowMs);

        const nowIso = new Date(nowMs).toISOString();
        const meta = {
            runId: this.runId,
            attempt: this.attempt,
            seq: this.nextStageSeq(stageId),
            totalUnits: Math.max(1, totalUnits),
            measurability: options?.measurability ?? 'direct',
            activityPrefix: options?.activityPrefix || stageId,
            provider: options?.provider,
            nowIso,
            error: options?.error,
        };
        const safeUnit: UnitProgress = {
            ...unit,
            verifiedPct: Math.max(0, Math.min(100, Math.round(unit.verifiedPct * 100) / 100)),
        };

        let mergedSummary: { status: StageStatus; verifiedPct: number; phase?: string } | null = null;
        try {
            const rawRes = await this.redis.eval(
                UPDATE_STAGE_UNIT_LUA,
                1,
                runStagesKey(this.runId),
                stageId,
                JSON.stringify(safeUnit),
                JSON.stringify(meta),
                String(PIPELINE_TTL_SECONDS)
            );
            if (typeof rawRes === 'string' && rawRes.startsWith('{')) {
                mergedSummary = JSON.parse(rawRes);
            }
        } catch {
            const existing = await this.getStageRecord(stageId);
            const merged = mergeStageUnitFallback(existing, stageId, totalUnits, safeUnit, meta);
            if (merged) {
                await this.redis.hset(runStagesKey(this.runId), stageId, JSON.stringify(merged));
                await this.redis.expire(runStagesKey(this.runId), PIPELINE_TTL_SECONDS);
                mergedSummary = { status: merged.status, verifiedPct: merged.verifiedPct, phase: merged.currentPhase };
            }
        }

        if (mergedSummary && stageId !== 'pipelineSettings') {
            this.notifyLiveUpdate({
                key: `stage:${stageId}`,
                status: mergedSummary.status,
                phase: mergedSummary.phase,
                pct: mergedSummary.verifiedPct,
                force: safeUnit.status === 'failure',
            });
        }
    }

    async pulseStageHeartbeat(stageId: StageId, currentActivity?: string): Promise<void> {
        const existing = await this.getStageRecord(stageId);
        if (!existing) return;
        if (existing.status !== 'running' && existing.status !== 'retrying') return;

        await this.updateStage(
            stageId,
            {
                status: existing.status,
                measurability: existing.measurability,
                verifiedPct: existing.verifiedPct,
                activeUnitBasePct: existing.activeUnitBasePct,
                activeUnitSpanPct: existing.activeUnitSpanPct,
                phaseStartedAt: existing.phaseStartedAt,
                expectedPhaseDurationMs: existing.expectedPhaseDurationMs,
                completedUnits: existing.completedUnits,
                totalUnits: existing.totalUnits,
                currentPhase: existing.currentPhase,
                currentActivity: currentActivity || existing.currentActivity,
                provider: existing.provider,
                fallbackUsed: existing.fallbackUsed,
                restoredFromCheckpointCount: existing.restoredFromCheckpointCount,
                units: existing.units,
                substeps: existing.substeps,
                staleAfterMs: existing.staleAfterMs,
                startedAt: existing.startedAt,
                error: existing.error,
            },
            { throttleKey: `heartbeat:${stageId}`, force: true }
        );
    }

    startStageHeartbeat(
        stageId: StageId,
        getActivity?: () => string | undefined,
        intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS
    ): () => void {
        const key = `stage:${stageId}`;
        this.stopHeartbeat(key);
        const timer = setInterval(() => {
            void this.pulseStageHeartbeat(stageId, getActivity?.()).catch(() => {});
        }, intervalMs);
        timer.unref?.();
        this.heartbeatTimers.set(key, timer);
        return () => this.stopHeartbeat(key);
    }

    async updateShort(
        input: ShortUpdateInput,
        options?: { throttleKey?: string; minIntervalMs?: number; force?: boolean }
    ): Promise<void> {
        const throttleKey = `short:${input.shortIndex}`;
        const minIntervalMs = options?.minIntervalMs ?? 0;
        const nowMs = Date.now();
        if (!options?.force && minIntervalMs > 0) {
            const prev = this.lastFlushAt.get(throttleKey) ?? 0;
            if (nowMs - prev < minIntervalMs) return;
        }
        this.lastFlushAt.set(throttleKey, nowMs);

        const nowIso = new Date(nowMs).toISOString();
        const record: ShortProgressRecord = {
            shortIndex: input.shortIndex,
            shortId: input.shortId,
            runId: this.runId,
            attempt: this.attempt,
            seq: this.nextShortSeq(input.shortIndex),
            status: input.status,
            verifiedPct: Math.max(0, Math.min(100, Math.round(input.verifiedPct * 100) / 100)),
            activeUnitBasePct: input.activeUnitBasePct,
            activeUnitSpanPct: input.activeUnitSpanPct,
            phaseStartedAt: input.phaseStartedAt,
            expectedPhaseDurationMs: input.expectedPhaseDurationMs,
            currentPhase: input.currentPhase,
            currentActivity: input.currentActivity,
            provider: input.provider,
            fallbackUsed: input.fallbackUsed,
            substeps: input.substeps,
            heartbeatAt: nowIso,
            staleAfterMs: input.staleAfterMs ?? 180_000,
            startedAt: input.startedAt ?? (input.status === 'running' ? nowIso : undefined),
            completedAt: input.completedAt ?? (['success', 'failure', 'skipped', 'cancelled'].includes(input.status) ? nowIso : undefined),
            updatedAt: nowIso,
            youtubeId: input.youtubeId,
            videoUrl: input.videoUrl,
            scheduledPublishTime: input.scheduledPublishTime,
            rank: input.rank,
            caption: input.caption,
            hook: input.hook,
            error: input.error,
            errorRetryable: input.errorRetryable,
        };

        try {
            await this.redis.eval(
                UPDATE_SHORT_LUA,
                1,
                runShortsKey(this.runId),
                String(input.shortIndex),
                JSON.stringify(record),
                String(PIPELINE_TTL_SECONDS)
            );
        } catch {
            await this.redis.hset(runShortsKey(this.runId), String(input.shortIndex), JSON.stringify(record));
            await this.redis.expire(runShortsKey(this.runId), PIPELINE_TTL_SECONDS);
        }
        if (!options?.throttleKey?.startsWith('heartbeat:')) {
            this.notifyLiveUpdate({
                key: `short:${input.shortIndex}`,
                status: input.status,
                phase: input.currentPhase,
                pct: record.verifiedPct,
            });
        }
    }

    async pulseShortHeartbeat(shortIndex: number): Promise<void> {
        const raw = await this.redis.hget(runShortsKey(this.runId), String(shortIndex));
        if (!raw) return;
        try {
            const existing = JSON.parse(raw) as ShortProgressRecord;
            if (existing.status !== 'running' && existing.status !== 'retrying') return;
            await this.updateShort(existing, { throttleKey: `heartbeat:short:${shortIndex}`, force: true });
        } catch {
            // ignore
        }
    }

    startShortHeartbeat(shortIndex: number, intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS): () => void {
        const key = `short:${shortIndex}`;
        this.stopHeartbeat(key);
        const timer = setInterval(() => {
            void this.pulseShortHeartbeat(shortIndex).catch(() => {});
        }, intervalMs);
        timer.unref?.();
        this.heartbeatTimers.set(key, timer);
        return () => this.stopHeartbeat(key);
    }

    stopHeartbeat(key: string): void {
        const existing = this.heartbeatTimers.get(key);
        if (existing) {
            clearInterval(existing);
            this.heartbeatTimers.delete(key);
        }
    }

    stopAllHeartbeats(): void {
        for (const timer of this.heartbeatTimers.values()) {
            clearInterval(timer);
        }
        this.heartbeatTimers.clear();
    }

    async recordSceneUrl(index: number, url: string): Promise<void> {
        const key = runSceneUrlsKey(this.runId);
        await this.redis.hset(key, String(index), url);
        await this.redis.expire(key, PIPELINE_TTL_SECONDS);
    }

    async recordVoiceoverUrl(index: number, url: string): Promise<void> {
        const key = runVoiceoverUrlsKey(this.runId);
        await this.redis.hset(key, String(index), url);
        await this.redis.expire(key, PIPELINE_TTL_SECONDS);
    }

    async saveCheckpoint(scope: string, field: string, entry: Omit<CheckpointEntry, 'attempt' | 'validatedAt'>): Promise<void> {
        const key = runCheckpointKey(this.runId, scope);
        const payload: CheckpointEntry = {
            ...entry,
            attempt: this.attempt,
            validatedAt: new Date().toISOString(),
        };
        await this.redis.hset(key, field, JSON.stringify(payload));
        await this.redis.expire(key, PIPELINE_TTL_SECONDS);
    }

    async getCheckpoint(scope: string, field: string): Promise<CheckpointEntry | null> {
        const raw = await this.redis.hget(runCheckpointKey(this.runId, scope), field);
        if (!raw) return null;
        try {
            return JSON.parse(raw) as CheckpointEntry;
        } catch {
            return null;
        }
    }

    async getAllCheckpoints(scope: string): Promise<Record<string, CheckpointEntry>> {
        const rawMap = await this.redis.hgetall(runCheckpointKey(this.runId, scope));
        const out: Record<string, CheckpointEntry> = {};
        for (const [k, v] of Object.entries(rawMap || {})) {
            try {
                out[k] = JSON.parse(v) as CheckpointEntry;
            } catch {
                // ignore malformed entry
            }
        }
        return out;
    }

    async deleteCheckpoint(scope: string, field: string): Promise<void> {
        await this.redis.hdel(runCheckpointKey(this.runId, scope), field);
    }

    async recordDurationMetric(metricKey: string, durationMs: number): Promise<void> {
        if (!Number.isFinite(durationMs) || durationMs <= 0) return;
        const key = metricDurationsKey(metricKey);
        await this.redis.lpush(key, String(Math.round(durationMs)));
        await this.redis.ltrim(key, 0, 19);
        await this.redis.expire(key, METRICS_TTL_SECONDS);
    }

    async getExpectedDurationMs(metricKey: string, defaultMs: number): Promise<number> {
        try {
            const raw = await this.redis.lrange(metricDurationsKey(metricKey), 0, 19);
            const samples = raw.map(Number).filter(n => Number.isFinite(n) && n > 0);
            return computeTrimmedMedianMs(samples, defaultMs);
        } catch {
            return defaultMs;
        }
    }

    async close(): Promise<void> {
        this.stopAllHeartbeats();
        if (this.ownsClient) {
            await this.redis.quit().catch(() => {
                this.redis.disconnect();
            });
        }
    }
}
