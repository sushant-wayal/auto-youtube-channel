import type Redis from 'ioredis';
import { computePipelineProgress } from './aggregator';
import {
    PipelineProgressSummary,
    RawShortProgressRecord,
    RawStageProgressRecord,
    STAGE_LABELS,
    StageId,
    VISIBLE_STAGE_IDS,
} from './types';

const EXPO_PUSH_API = 'https://exp.host/--/api/v2/push/send';
const PUSH_TOKEN_KEY = 'push:token';

export const LIVE_NOTIF_TTL_SECONDS = 86_400; // 24h auto-expiry; avoids extra DEL commands
export const LIVE_NOTIF_MIN_PCT_DELTA = 1;
export const LIVE_NOTIF_MIN_INTERVAL_MS = 30_000;

export type LiveNotificationStatus = 'running' | 'success' | 'failure' | 'partial_failure' | 'cancelled';

export interface LiveNotificationPayload {
    type: 'pipeline_progress';
    runId: string;
    attempt: number;
    seqTs: number;
    status: LiveNotificationStatus;
    videoId: string;
    videoTitle: string;
    pct: number;
    stageId: string;
    stageLabel: string;
    activity: string;
    completedUnits?: number;
    totalUnits?: number;
}

export interface LiveNotificationState {
    attempt: number;
    seqTs: number;
    status: LiveNotificationStatus;
    pct: number;
    stageId: string;
    stageLabel: string;
    videoTitle: string;
    completedUnits?: number;
    sentAt: number;
}

export interface LiveUpdateDecision {
    send: boolean;
    reason: string;
}

export interface LiveUpdateResult {
    ok: boolean;
    sent: boolean;
    reason: string;
    payload?: LiveNotificationPayload;
    redisCommands: number;
    error?: string;
}

const TERMINAL_STATUSES = new Set<LiveNotificationStatus>(['success', 'failure', 'partial_failure', 'cancelled']);

// shortcut: per-instance fast-path cache reduces Redis reads on warm serverless instances;
// cross-instance dedup still uses the single pipeline:live-notif:{runId} key in Redis.
const warmStateCache = new Map<string, { state: LiveNotificationState; checkedAt: number }>();

export function liveNotifKey(runId: string): string {
    return `pipeline:live-notif:${runId}`;
}

function safeJsonParse<T>(raw: string | undefined | null): T | null {
    if (!raw) return null;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

export function isTerminalLiveStatus(status: LiveNotificationStatus): boolean {
    return TERMINAL_STATUSES.has(status);
}

/**
 * Derive current stage metadata strictly from the existing PipelineProgressSummary
 * produced by computePipelineProgress(). Never recalculates percentages.
 */
export function buildLiveNotificationPayload(
    progress: PipelineProgressSummary,
    options?: {
        overrideStatus?: LiveNotificationStatus;
        seqTs?: number;
        videoId?: string;
        videoTitle?: string;
    }
): LiveNotificationPayload {
    const status: LiveNotificationStatus = options?.overrideStatus ?? progress.overallStatus;
    const isTerminal = isTerminalLiveStatus(status);

    let stageId = '';
    let stageLabel = 'Starting pipeline';
    let activity = 'Preparing pipeline run';
    let completedUnits: number | undefined;
    let totalUnits: number | undefined;

    if (status === 'success') {
        stageId = 'completed';
        stageLabel = 'Completed';
        activity = 'Video pipeline completed';
    } else if (status === 'failure' || status === 'cancelled') {
        const failed = VISIBLE_STAGE_IDS.map(id => progress.stages[id]).find(
            s => s && (s.status === 'failure' || s.status === 'cancelled')
        );
        stageId = failed?.stageId ?? 'failed';
        stageLabel = failed?.label ?? (status === 'cancelled' ? 'Cancelled' : 'Failed');
        activity = failed?.currentActivity || (status === 'cancelled' ? 'Pipeline cancelled' : 'Pipeline failed');
    } else if (status === 'partial_failure') {
        stageId = 'partial_failure';
        stageLabel = 'Completed with warnings';
        activity = 'Video uploaded; non-blocking stage failed';
    } else {
        const activeVisible = VISIBLE_STAGE_IDS.map(id => progress.stages[id]).find(
            s => s && (s.status === 'running' || s.status === 'retrying')
        );
        const linkShorts = progress.internalStages?.linkShorts;
        if (activeVisible) {
            stageId = activeVisible.stageId;
            stageLabel = activeVisible.label;
            activity = activeVisible.currentActivity || `Running ${activeVisible.label}...`;
            if (activeVisible.totalUnits > 1) {
                completedUnits = activeVisible.completedUnits;
                totalUnits = activeVisible.totalUnits;
            }
        } else if (linkShorts && (linkShorts.status === 'running' || linkShorts.status === 'retrying')) {
            stageId = 'linkShorts';
            stageLabel = STAGE_LABELS.linkShorts;
            activity = linkShorts.currentActivity || 'Linking shorts to long-form video...';
        } else {
            const nextPending = VISIBLE_STAGE_IDS.map(id => progress.stages[id]).find(s => s && s.status === 'pending');
            if (nextPending) {
                stageId = nextPending.stageId;
                stageLabel = nextPending.label;
                activity = 'Starting next stage...';
            }
        }
    }

    const rawPct = isTerminal && status === 'success' ? 100 : Math.round(progress.overall.displayPct);
    const pct = Math.max(0, Math.min(isTerminal ? 100 : 99, Number.isFinite(rawPct) ? rawPct : 0));

    return {
        type: 'pipeline_progress',
        runId: String(progress.runId),
        attempt: progress.attempt || 1,
        seqTs: options?.seqTs ?? Date.now(),
        status,
        videoId: options?.videoId || progress.videoId || String(progress.runId),
        videoTitle: (options?.videoTitle || progress.videoTitle || 'Pipeline Run').slice(0, 120),
        pct,
        stageId,
        stageLabel: stageLabel.slice(0, 60),
        activity: activity.slice(0, 120),
        ...(typeof totalUnits === 'number' && totalUnits > 1 ? { completedUnits: completedUnits ?? 0, totalUnits } : {}),
    };
}

/**
 * Decides whether to emit a data-only push update.
 * Terminal states, new attempts, and stage/status transitions bypass throttling.
 */
export function shouldSendLiveUpdate(
    prev: LiveNotificationState | null,
    next: LiveNotificationPayload,
    nowMs: number,
    force = false
): LiveUpdateDecision {
    if (force) return { send: true, reason: 'forced' };
    if (!prev) return { send: true, reason: 'initial' };

    if (next.attempt < prev.attempt) {
        return { send: false, reason: 'stale_attempt' };
    }
    if (next.attempt > prev.attempt) {
        return { send: true, reason: 'new_attempt' };
    }

    // Never resurrect a terminal notification for the same attempt
    if (isTerminalLiveStatus(prev.status) && !isTerminalLiveStatus(next.status)) {
        return { send: false, reason: 'already_terminal' };
    }

    if (isTerminalLiveStatus(next.status)) {
        if (prev.status === next.status) {
            return { send: false, reason: 'duplicate_terminal' };
        }
        return { send: true, reason: 'terminal_transition' };
    }

    if (prev.status !== next.status) {
        return { send: true, reason: 'status_changed' };
    }

    if (prev.stageId !== next.stageId || prev.stageLabel !== next.stageLabel) {
        return { send: true, reason: 'stage_changed' };
    }

    if (typeof prev.completedUnits === 'number' && typeof next.completedUnits === 'number' && next.completedUnits > prev.completedUnits) {
        return { send: true, reason: 'unit_completed' };
    }

    const titleChanged = prev.videoTitle !== next.videoTitle && next.videoTitle !== 'Daily Video Pipeline';
    if (titleChanged && !prev.videoTitle.includes(next.videoTitle)) {
        return { send: true, reason: 'title_resolved' };
    }

    const pctDelta = Math.abs(next.pct - prev.pct);
    const elapsedMs = Math.max(0, nowMs - prev.sentAt);
    if (pctDelta === 0) {
        return { send: false, reason: 'unchanged' };
    }
    if (pctDelta < LIVE_NOTIF_MIN_PCT_DELTA) {
        return { send: false, reason: 'below_pct_threshold' };
    }
    if (elapsedMs < LIVE_NOTIF_MIN_INTERVAL_MS) {
        return { send: false, reason: 'cooldown' };
    }
    return { send: true, reason: 'progress_delta' };
}

/**
 * Sends a silent, data-only payload through Expo Push API (no title/body/sound)
 * so Android routes it to SerenityMessagingService without displaying a duplicate alert.
 */
export async function sendLiveProgressPush(
    pushToken: string,
    payload: LiveNotificationPayload,
    fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string }> {
    const resp = await fetchImpl(EXPO_PUSH_API, {
        method: 'POST',
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            to: pushToken,
            priority: 'high',
            data: payload,
        }),
    });

    if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        return { ok: false, error: `Expo push API returned ${resp.status}: ${text}` };
    }
    return { ok: true };
}

/**
 * Zero-extra-Redis-command terminal cancellation helper for POST /api/pipeline-status
 * when pushToken & metadata are already loaded in memory.
 */
export async function sendTerminalLiveUpdate(
    pushToken: string,
    info: {
        runId: string;
        attempt: number;
        status: LiveNotificationStatus;
        videoId: string;
        videoTitle: string;
    },
    fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string }> {
    const payload: LiveNotificationPayload = {
        type: 'pipeline_progress',
        runId: String(info.runId),
        attempt: info.attempt || 1,
        seqTs: Date.now(),
        status: info.status,
        videoId: info.videoId,
        videoTitle: info.videoTitle.slice(0, 120),
        pct: info.status === 'success' ? 100 : 0,
        stageId: info.status,
        stageLabel: info.status === 'success' ? 'Completed' : info.status === 'cancelled' ? 'Cancelled' : 'Failed',
        activity: '',
    };
    warmStateCache.set(String(info.runId), {
        state: {
            attempt: payload.attempt,
            seqTs: payload.seqTs,
            status: payload.status,
            pct: payload.pct,
            stageId: payload.stageId,
            stageLabel: payload.stageLabel,
            videoTitle: payload.videoTitle,
            sentAt: payload.seqTs,
        },
        checkedAt: payload.seqTs,
    });
    return sendLiveProgressPush(pushToken, payload, fetchImpl);
}

/**
 * Redis-minimal live pipeline notifier.
 * Uses at most 1 pipeline batch (5 reads) + 1 conditional SET (only when actually sending).
 * Warm-instance cooldown skips Redis completely for rapid duplicate calls.
 */
export async function sendLivePipelineUpdate(
    redis: Redis,
    runId: string,
    options?: {
        force?: boolean;
        overrideStatus?: LiveNotificationStatus;
        nowMs?: number;
        fetchImpl?: typeof fetch;
        skipWarmCache?: boolean;
    }
): Promise<LiveUpdateResult> {
    const runIdStr = String(runId || '').trim();
    if (!runIdStr) {
        return { ok: false, sent: false, reason: 'missing_run_id', redisCommands: 0 };
    }

    const nowMs = options?.nowMs ?? Date.now();
    const force = Boolean(options?.force);

    // Fast-path: avoid hitting Redis when a warm instance just pushed within cooldown window
    if (!force && !options?.overrideStatus && !options?.skipWarmCache) {
        const warm = warmStateCache.get(runIdStr);
        if (warm && nowMs - warm.state.sentAt < LIVE_NOTIF_MIN_INTERVAL_MS && !isTerminalLiveStatus(warm.state.status)) {
            return { ok: true, sent: false, reason: 'warm_cooldown', redisCommands: 0 };
        }
    }

    // Single round-trip reading only the 5 minimal keys (no legacy lists, history, or ideas)
    const pipe = redis.pipeline();
    pipe.get(PUSH_TOKEN_KEY);
    pipe.hgetall(`pipeline:run:${runIdStr}:meta`);
    pipe.hgetall(`pipeline:run:${runIdStr}:stages`);
    pipe.hgetall(`pipeline:run:${runIdStr}:shorts`);
    pipe.get(liveNotifKey(runIdStr));
    const results = await pipe.exec();
    let redisCommands = 5;

    if (!results) {
        return { ok: false, sent: false, reason: 'redis_pipeline_empty', redisCommands };
    }

    const pushToken = results[0]?.[1] as string | null;
    if (!pushToken) {
        return { ok: true, sent: false, reason: 'no_push_token', redisCommands };
    }

    const runMeta = (results[1]?.[1] || {}) as Record<string, string>;
    if (Object.keys(runMeta).length === 0 && !options?.overrideStatus) {
        return { ok: true, sent: false, reason: 'no_run_meta', redisCommands };
    }

    const runStagesRaw = (results[2]?.[1] || {}) as Record<string, string>;
    const runShortsRaw = (results[3]?.[1] || {}) as Record<string, string>;
    const prevState = safeJsonParse<LiveNotificationState>(results[4]?.[1] as string | null);

    const stageRecords: Partial<Record<StageId, RawStageProgressRecord>> = {};
    for (const [k, raw] of Object.entries(runStagesRaw)) {
        const parsed = safeJsonParse<RawStageProgressRecord>(raw);
        if (parsed) stageRecords[k as StageId] = parsed;
    }

    const shorts = Object.values(runShortsRaw)
        .map(raw => safeJsonParse<RawShortProgressRecord>(raw))
        .filter((s): s is RawShortProgressRecord => Boolean(s));

    const metaAttempt = parseInt(runMeta.attempt || '1', 10) || 1;
    // Derive attempt from the highest stage record too so reruns started straight in GitHub Actions
    // advance past an earlier terminal live-notification latch instead of dropping as already_terminal.
    const maxStageAttempt = Object.values(stageRecords).reduce(
        (max, rec) => Math.max(max, rec?.attempt || 0),
        0
    );
    const attempt = Math.max(metaAttempt, maxStageAttempt);
    const expectedScenes = parseInt(runMeta.expectedScenes || '0', 10) || 0;
    const expectedShorts = parseInt(runMeta.expectedShorts || '0', 10) || shorts.length;

    const progress = computePipelineProgress({
        runId: runIdStr,
        attempt,
        videoId: runMeta.videoId || runIdStr,
        videoTitle: runMeta.videoTitle || runMeta.videoId || 'Pipeline Run',
        overallStatusRaw: options?.overrideStatus || runMeta.overallStatus || 'running',
        ranAt: runMeta.ranAt || null,
        sceneRenderMethod: runMeta.sceneRenderMethod || null,
        voiceoverProvider: runMeta.voiceoverProvider || null,
        expectedScenes,
        expectedShorts,
        stageRecords,
        shorts,
        nowMs,
    });

    const payload = buildLiveNotificationPayload(progress, {
        overrideStatus: options?.overrideStatus,
        seqTs: nowMs,
        videoId: runMeta.videoId || progress.videoId,
        videoTitle: runMeta.videoTitle || progress.videoTitle,
    });

    const decision = shouldSendLiveUpdate(prevState, payload, nowMs, force);
    if (!decision.send) {
        if (prevState) {
            warmStateCache.set(runIdStr, { state: prevState, checkedAt: nowMs });
        }
        return { ok: true, sent: false, reason: decision.reason, payload, redisCommands };
    }

    const pushRes = await sendLiveProgressPush(pushToken, payload, options?.fetchImpl);
    if (!pushRes.ok) {
        return { ok: false, sent: false, reason: 'push_failed', payload, redisCommands, error: pushRes.error };
    }

    const nextState: LiveNotificationState = {
        attempt: payload.attempt,
        seqTs: payload.seqTs,
        status: payload.status,
        pct: payload.pct,
        stageId: payload.stageId,
        stageLabel: payload.stageLabel,
        videoTitle: payload.videoTitle,
        ...(typeof payload.completedUnits === 'number' ? { completedUnits: payload.completedUnits } : {}),
        sentAt: nowMs,
    };
    await redis.set(liveNotifKey(runIdStr), JSON.stringify(nextState), 'EX', LIVE_NOTIF_TTL_SECONDS);
    redisCommands += 1;
    warmStateCache.set(runIdStr, { state: nextState, checkedAt: nowMs });

    return { ok: true, sent: true, reason: decision.reason, payload, redisCommands };
}

export function clearWarmLiveNotifCache(): void {
    warmStateCache.clear();
}
