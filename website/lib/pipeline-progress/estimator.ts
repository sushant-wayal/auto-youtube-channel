import { HeartbeatStatus, MeasurabilityKind, PipelineProgressSummary, StageStatus, VISIBLE_STAGE_IDS, VisibleStageId } from './types';

export const ESTIMATE_PRIMARY_CEILING = 0.88;
export const ESTIMATE_HARD_CEILING = 0.92;
export const ESTIMATE_STEEP_K = 1.55;

/**
 * Bounded asymptotic curve that advances smoothly while a worker is alive
 * and holds at ESTIMATE_HARD_CEILING (92%) if expected duration is exceeded.
 */
export function computeBoundedEstimateRatio(elapsedMs: number, expectedMs: number): number {
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
    if (!Number.isFinite(expectedMs) || expectedMs <= 0) return 0;

    const ratio = elapsedMs / expectedMs;
    if (ratio <= 1) {
        return ESTIMATE_PRIMARY_CEILING * (1 - Math.exp(-ESTIMATE_STEEP_K * ratio));
    }

    const atExpected = ESTIMATE_PRIMARY_CEILING * (1 - Math.exp(-ESTIMATE_STEEP_K));
    const tail = 1 - Math.exp(-0.5 * (ratio - 1));
    return Math.min(ESTIMATE_HARD_CEILING, atExpected + (ESTIMATE_HARD_CEILING - atExpected) * tail);
}

export function evaluateHeartbeat(
    heartbeatAt: string | undefined | null,
    staleAfterMs: number,
    status: StageStatus,
    nowMs: number
): HeartbeatStatus {
    if (!heartbeatAt) {
        return {
            lastBeatAt: null,
            ageMs: null,
            staleAfterMs,
            state: 'unknown',
        };
    }

    const beatMs = new Date(heartbeatAt).getTime();
    if (!Number.isFinite(beatMs)) {
        return {
            lastBeatAt: heartbeatAt,
            ageMs: null,
            staleAfterMs,
            state: 'unknown',
        };
    }

    const ageMs = Math.max(0, nowMs - beatMs);
    const isActive = status === 'running' || status === 'retrying';
    const isStale = isActive && ageMs > staleAfterMs;

    return {
        lastBeatAt: heartbeatAt,
        ageMs,
        staleAfterMs,
        state: isStale ? 'stale' : 'alive',
    };
}

/**
 * Computes verifiedPct, estimatedPct (estimated-only delta), and displayPct
 * for a stage or short record without ever letting estimates reach 100% or
 * advance once a worker's heartbeat becomes stale.
 */
export function resolveHybridPercentages(params: {
    status: StageStatus;
    measurability: MeasurabilityKind;
    verifiedPct: number;
    activeUnitBasePct?: number;
    activeUnitSpanPct?: number;
    phaseStartedAt?: string;
    expectedPhaseDurationMs?: number;
    heartbeat: HeartbeatStatus;
    nowMs: number;
}): {
    verifiedPct: number;
    estimatedPct: number;
    displayPct: number;
    isEstimated: boolean;
} {
    const clampedVerified = Math.max(0, Math.min(100, Number(params.verifiedPct) || 0));

    if (params.status === 'success') {
        return { verifiedPct: 100, estimatedPct: 0, displayPct: 100, isEstimated: false };
    }

    if (params.status === 'skipped') {
        return { verifiedPct: 0, estimatedPct: 0, displayPct: 0, isEstimated: false };
    }

    if (params.status !== 'running' && params.status !== 'retrying') {
        const rounded = Math.round(clampedVerified * 10) / 10;
        return { verifiedPct: rounded, estimatedPct: 0, displayPct: rounded, isEstimated: false };
    }

    if (
        params.measurability === 'unpredictable' ||
        !params.phaseStartedAt ||
        !params.expectedPhaseDurationMs ||
        !params.activeUnitSpanPct ||
        params.activeUnitSpanPct <= 0
    ) {
        const rounded = Math.round(clampedVerified * 10) / 10;
        return { verifiedPct: rounded, estimatedPct: 0, displayPct: rounded, isEstimated: false };
    }

    const phaseStartMs = new Date(params.phaseStartedAt).getTime();
    if (!Number.isFinite(phaseStartMs)) {
        const rounded = Math.round(clampedVerified * 10) / 10;
        return { verifiedPct: rounded, estimatedPct: 0, displayPct: rounded, isEstimated: false };
    }

    // Freeze time at lastBeatAt if worker heartbeat is stale so apparent progress stops advancing
    const lastBeatMs = params.heartbeat.lastBeatAt ? new Date(params.heartbeat.lastBeatAt).getTime() : NaN;
    const effectiveNowMs =
        params.heartbeat.state === 'stale' && Number.isFinite(lastBeatMs)
            ? Math.max(phaseStartMs, lastBeatMs)
            : params.nowMs;

    const elapsedMs = Math.max(0, effectiveNowMs - phaseStartMs);
    const ratio = computeBoundedEstimateRatio(elapsedMs, params.expectedPhaseDurationMs);

    const basePct = Math.max(clampedVerified, params.activeUnitBasePct ?? clampedVerified);
    const projectedTotal = Math.min(99, basePct + ratio * params.activeUnitSpanPct);
    const estimatedDelta = Math.max(0, projectedTotal - clampedVerified);

    const verifiedRounded = Math.round(clampedVerified * 10) / 10;
    const estimatedRounded = Math.round(estimatedDelta * 10) / 10;
    const displayRounded = Math.min(99, Math.round((verifiedRounded + estimatedRounded) * 10) / 10);

    return {
        verifiedPct: verifiedRounded,
        estimatedPct: estimatedRounded,
        displayPct: displayRounded,
        isEstimated: estimatedRounded > 0,
    };
}

export function computeTrimmedMedianMs(samples: number[], fallbackMs: number): number {
    const valid = samples.filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    if (valid.length === 0) return fallbackMs;
    const trim = valid.length >= 5 ? Math.floor(valid.length * 0.1) : 0;
    const trimmed = valid.slice(trim, valid.length - trim);
    const mid = Math.floor(trimmed.length / 2);
    if (trimmed.length % 2 === 1) return trimmed[mid];
    return Math.round((trimmed[mid - 1] + trimmed[mid]) / 2);
}

export function formatProgressPct(pct: number, showDecimal: boolean): string {
    const safe = Math.max(0, Math.min(100, Number(pct) || 0));
    if (!showDecimal || safe === 0 || safe >= 100) return `${Math.round(safe)}%`;
    return `${safe.toFixed(1)}%`;
}

/**
 * Pure client-side interpolation reusing server phase anchors so UIs glide smoothly
 * every second between 10s polls with zero extra Redis/API calls.
 * Automatically freezes if a worker's heartbeat goes stale.
 */
export function interpolatePipelineSummary(
    summary: PipelineProgressSummary,
    nowMs: number
): PipelineProgressSummary {
    if (summary.overallStatus !== 'running') return summary;

    const nextStages = { ...summary.stages };
    let hasChange = false;

    const nextShortItems = summary.shortsProgress.items.map((item) => {
        if (item.status !== 'running' && item.status !== 'retrying') return item;
        const hb = evaluateHeartbeat(item.heartbeat.lastBeatAt, item.heartbeat.staleAfterMs, item.status, nowMs);
        const pcts = resolveHybridPercentages({
            status: item.status,
            measurability: 'partial',
            verifiedPct: item.verifiedPct,
            activeUnitBasePct: item.activeUnitBasePct,
            activeUnitSpanPct: item.activeUnitSpanPct,
            phaseStartedAt: item.phaseStartedAt,
            expectedPhaseDurationMs: item.expectedPhaseDurationMs,
            heartbeat: hb,
            nowMs,
        });
        if (pcts.displayPct !== item.displayPct || hb.state !== item.heartbeat.state) {
            hasChange = true;
            return { ...item, ...pcts, heartbeat: hb };
        }
        return item;
    });

    for (const id of VISIBLE_STAGE_IDS) {
        const st = summary.stages[id];
        if (!st || (st.status !== 'running' && st.status !== 'retrying')) continue;

        if (id === 'shortsProcessing' && nextShortItems.length > 0) {
            const vPct = Math.round((nextShortItems.reduce((a, s) => a + s.verifiedPct, 0) / nextShortItems.length) * 10) / 10;
            const ePct = Math.round((nextShortItems.reduce((a, s) => a + s.estimatedPct, 0) / nextShortItems.length) * 10) / 10;
            const done = nextShortItems.filter(s => s.status === 'success').length;
            const dPct = Math.min(done === nextShortItems.length ? 100 : 99, Math.round((vPct + ePct) * 10) / 10);
            if (dPct !== st.displayPct) {
                hasChange = true;
                nextStages[id] = { ...st, verifiedPct: vPct, estimatedPct: ePct, displayPct: dPct, isEstimated: ePct > 0 };
            }
            continue;
        }

        const hb = evaluateHeartbeat(st.heartbeat.lastBeatAt, st.heartbeat.staleAfterMs, st.status, nowMs);
        const pcts = resolveHybridPercentages({
            status: st.status,
            measurability: st.measurability,
            verifiedPct: st.verifiedPct,
            activeUnitBasePct: st.activeUnitBasePct,
            activeUnitSpanPct: st.activeUnitSpanPct,
            phaseStartedAt: st.phaseStartedAt,
            expectedPhaseDurationMs: st.expectedPhaseDurationMs,
            heartbeat: hb,
            nowMs,
        });
        if (pcts.displayPct !== st.displayPct || hb.state !== st.heartbeat.state) {
            hasChange = true;
            nextStages[id] = { ...st, ...pcts, heartbeat: hb };
        }
    }

    if (!hasChange) return summary;

    let overallVerified = 0;
    let overallEstimated = 0;
    const staleStages: string[] = [];
    for (const id of VISIBLE_STAGE_IDS) {
        const s = nextStages[id];
        overallVerified += (s.weightPct * s.verifiedPct) / 100;
        overallEstimated += (s.weightPct * s.estimatedPct) / 100;
        if (s.heartbeat.state === 'stale') staleStages.push(s.label);
    }

    const verifiedRounded = Math.min(99, Math.round(overallVerified * 10) / 10);
    const estimatedRounded = Math.round(overallEstimated * 10) / 10;
    const displayRounded = Math.min(99, Math.round((verifiedRounded + estimatedRounded) * 10) / 10);

    const shortsSt = nextStages.shortsProcessing;
    return {
        ...summary,
        stages: nextStages,
        overall: {
            ...summary.overall,
            verifiedPct: verifiedRounded,
            estimatedPct: estimatedRounded,
            displayPct: displayRounded,
            hasStaleWorker: staleStages.length > 0,
            staleStages,
        },
        shortsProgress: {
            ...summary.shortsProgress,
            verifiedPct: shortsSt.verifiedPct,
            estimatedPct: shortsSt.estimatedPct,
            displayPct: shortsSt.displayPct,
            items: nextShortItems,
        },
    };
}
