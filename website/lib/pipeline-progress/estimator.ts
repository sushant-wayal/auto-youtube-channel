import { HeartbeatStatus, MeasurabilityKind, StageStatus } from './types';

export const ESTIMATE_PRIMARY_CEILING = 0.85;
export const ESTIMATE_HARD_CEILING = 0.92;
export const ESTIMATE_STEEP_K = 2.2;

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
