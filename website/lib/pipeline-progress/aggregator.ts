import { evaluateHeartbeat, resolveHybridPercentages } from './estimator';
import {
    HeartbeatStatus,
    InternalStageId,
    PipelineProgressSummary,
    RawShortProgressRecord,
    RawStageProgressRecord,
    ShortProgressView,
    STAGE_LABELS,
    StageId,
    StageProgressView,
    StageStatus,
    VISIBLE_STAGE_IDS,
    VisibleStageId,
} from './types';

export interface AggregatePipelineInput {
    runId: string;
    attempt: number;
    videoId: string;
    videoTitle: string;
    overallStatusRaw?: string | null;
    ranAt?: string | null;
    sceneRenderMethod?: string | null;
    voiceoverProvider?: string | null;
    expectedScenes?: number;
    expectedShorts?: number;
    stageRecords?: Partial<Record<StageId, RawStageProgressRecord>>;
    legacyJobs?: Record<string, string | null | undefined>;
    sceneUrls?: string[];
    voiceoverUrls?: string[];
    completedUnitIndices?: {
        renderScenes?: number[];
        generateVoiceover?: number[];
    };
    shorts?: RawShortProgressRecord[];
    nowMs?: number;
}

const DEFAULT_STALE_MS = 180_000;

/**
 * Prefix-locked workload weights across the 8 visible stages.
 * Prefix (populateIdeas + generateScript) is locked at 10% so discovering the actual
 * scene count S or shorts count M after generateScript never causes overall % to drop.
 */
export function computeStageWeights(params: {
    sceneCount: number;
    shortsCount: number;
    sceneRenderMethod?: string | null;
    voiceoverProvider?: string | null;
    skippedStages?: Set<VisibleStageId>;
}): Record<VisibleStageId, number> {
    const S = Math.max(1, params.sceneCount || 7);
    const M = Math.max(0, params.shortsCount);
    const isAiRender = (params.sceneRenderMethod || '').toLowerCase() === 'ai';
    const isF5Vo = (params.voiceoverProvider || '').toLowerCase() === 'f5';

    const prefix: Record<'populateIdeas' | 'generateScript', number> = {
        populateIdeas: 4,
        generateScript: 6,
    };

    const downstreamRaw: Record<Exclude<VisibleStageId, 'populateIdeas' | 'generateScript'>, number> = {
        generateVoiceover: Math.max(12, S * (isF5Vo ? 4.5 : 2.5)),
        renderScenes: Math.max(12, S * (isAiRender ? 5 : 3.5)),
        generateThumbnail: 6,
        assembleLongForm: Math.max(10, S * 1.8),
        uploadYoutube: 8,
        shortsProcessing: M === 0 ? 0 : M * 8,
    };

    if (params.skippedStages) {
        for (const id of params.skippedStages) {
            if (id in downstreamRaw) {
                downstreamRaw[id as keyof typeof downstreamRaw] = 0;
            }
        }
    }

    const downstreamSum = Object.values(downstreamRaw).reduce((a, b) => a + b, 0) || 1;
    const downstreamBudget = 90;

    return {
        populateIdeas: prefix.populateIdeas,
        generateScript: prefix.generateScript,
        renderScenes: (downstreamRaw.renderScenes / downstreamSum) * downstreamBudget,
        generateVoiceover: (downstreamRaw.generateVoiceover / downstreamSum) * downstreamBudget,
        generateThumbnail: (downstreamRaw.generateThumbnail / downstreamSum) * downstreamBudget,
        assembleLongForm: (downstreamRaw.assembleLongForm / downstreamSum) * downstreamBudget,
        uploadYoutube: (downstreamRaw.uploadYoutube / downstreamSum) * downstreamBudget,
        shortsProcessing: (downstreamRaw.shortsProcessing / downstreamSum) * downstreamBudget,
    };
}

function mapLegacyJobStatus(raw: string | null | undefined): StageStatus {
    switch (raw) {
        case 'success':
            return 'success';
        case 'failure':
            return 'failure';
        case 'running':
            return 'running';
        case 'skipped':
            return 'skipped';
        case 'cancelled':
            return 'cancelled';
        default:
            return 'pending';
    }
}

function defaultMeasurability(stageId: StageId): RawStageProgressRecord['measurability'] {
    switch (stageId) {
        case 'generateScript':
            return 'opaque';
        case 'renderScenes':
        case 'uploadYoutube':
        case 'shortsProcessing':
        case 'linkShorts':
            return 'direct';
        default:
            return 'partial';
    }
}

function buildShortViews(
    shorts: RawShortProgressRecord[],
    shortsJobStatus: StageStatus,
    nowMs: number
): ShortProgressView[] {
    return shorts
        .slice()
        .sort((a, b) => a.shortIndex - b.shortIndex)
        .map(s => {
            let status: StageStatus = s.status || 'pending';
            if ((s.youtubeId || s.videoUrl) && status !== 'failure') {
                status = 'success';
            } else if (status === 'pending' && shortsJobStatus === 'failure') {
                status = 'failure';
            }

            const heartbeat = evaluateHeartbeat(
                s.heartbeatAt || s.updatedAt,
                s.staleAfterMs ?? DEFAULT_STALE_MS,
                status,
                nowMs
            );

            const baseVerified =
                status === 'success'
                    ? 100
                    : typeof s.verifiedPct === 'number'
                        ? s.verifiedPct
                        : 0;

            const pcts = resolveHybridPercentages({
                status,
                measurability: 'partial',
                verifiedPct: baseVerified,
                activeUnitBasePct: s.activeUnitBasePct,
                activeUnitSpanPct: s.activeUnitSpanPct,
                phaseStartedAt: s.phaseStartedAt,
                expectedPhaseDurationMs: s.expectedPhaseDurationMs,
                heartbeat,
                nowMs,
            });

            return {
                shortIndex: s.shortIndex,
                shortId: s.shortId,
                hook: s.hook,
                caption: s.caption,
                status,
                ...pcts,
                activeUnitBasePct: s.activeUnitBasePct,
                activeUnitSpanPct: s.activeUnitSpanPct,
                phaseStartedAt: s.phaseStartedAt,
                expectedPhaseDurationMs: s.expectedPhaseDurationMs,
                currentPhase: s.currentPhase,
                currentActivity:
                    s.currentActivity ||
                    (status === 'success'
                        ? 'Uploaded & scheduled'
                        : status === 'failure'
                            ? s.error || 'Short processing failed'
                            : status === 'running'
                                ? 'Processing short...'
                                : 'Waiting in shorts queue'),
                provider: s.provider,
                fallbackUsed: s.fallbackUsed,
                substeps: s.substeps,
                heartbeat,
                youtubeId: s.youtubeId,
                videoUrl: s.videoUrl,
                scheduledPublishTime: s.scheduledPublishTime,
                rank: s.rank,
                startedAt: s.startedAt,
                completedAt: s.completedAt,
                error: s.error,
                errorRetryable: s.errorRetryable,
            };
        });
}

function buildStageView(
    stageId: StageId,
    raw: RawStageProgressRecord | undefined,
    legacyStatus: StageStatus,
    fallbackUnits: { completed: number; total: number; doneIndices?: number[] },
    weightPct: number,
    nowMs: number
): StageProgressView {
    const status = raw?.status ?? legacyStatus;
    const measurability = raw?.measurability ?? defaultMeasurability(stageId);
    const heartbeat = evaluateHeartbeat(
        raw?.heartbeatAt || raw?.updatedAt,
        raw?.staleAfterMs ?? DEFAULT_STALE_MS,
        status,
        nowMs
    );

    const totalUnits = Math.max(raw?.totalUnits ?? 0, fallbackUnits.total);
    let mergedUnits = raw?.units ? raw.units.map(u => ({ ...u })) : undefined;
    if (fallbackUnits.doneIndices && fallbackUnits.doneIndices.length > 0 && status !== 'success') {
        const byIdx = new Map<number, (NonNullable<RawStageProgressRecord['units']>)[number]>();
        for (const u of mergedUnits || []) byIdx.set(u.index, u);
        for (const idx of fallbackUnits.doneIndices) {
            if (!Number.isFinite(idx) || idx < 0) continue;
            const prev = byIdx.get(idx);
            byIdx.set(idx, {
                ...prev,
                index: idx,
                id: prev?.id || `scene-${idx + 1}`,
                status: 'success',
                phase: 'complete',
                verifiedPct: 100,
                detail: prev?.detail || `Scene ${idx + 1}`,
            });
        }
        mergedUnits = Array.from(byIdx.values()).sort((a, b) => a.index - b.index);
    }

    const mergedCompletedCount = mergedUnits
        ? mergedUnits.filter(u => u.status === 'success').length
        : 0;
    const completedUnits = raw
        ? Math.max(raw.completedUnits, fallbackUnits.completed, mergedCompletedCount)
        : (status === 'success' ? Math.max(1, fallbackUnits.total) : fallbackUnits.completed);

    let verifiedPct = raw?.verifiedPct ?? 0;
    if (status === 'success') {
        verifiedPct = 100;
    } else if (totalUnits > 0 && mergedUnits && mergedUnits.length > 0 && (stageId === 'renderScenes' || stageId === 'generateVoiceover')) {
        // Only count completed (100%) and actively running/retrying units — failed units contribute 0% (never inflate 3/8 to 60%).
        const pctSum = mergedUnits.reduce((sum, u) => {
            if (u.status === 'success') return sum + 100;
            if (u.status === 'running' || u.status === 'retrying') return sum + Math.max(0, Math.min(100, u.verifiedPct || 0));
            return sum;
        }, 0);
        verifiedPct = Math.min(99, Math.round((pctSum / totalUnits) * 100) / 100);
    } else if (totalUnits > 0 && fallbackUnits.completed > 0) {
        const floorPct = Math.min(99, Math.round(((fallbackUnits.completed / totalUnits) * 100) * 100) / 100);
        verifiedPct = Math.max(verifiedPct, floorPct);
    }

    const pcts = resolveHybridPercentages({
        status,
        measurability,
        verifiedPct,
        activeUnitBasePct: raw?.activeUnitBasePct,
        activeUnitSpanPct: raw?.activeUnitSpanPct,
        phaseStartedAt: raw?.phaseStartedAt,
        expectedPhaseDurationMs: raw?.expectedPhaseDurationMs,
        heartbeat,
        nowMs,
    });

    const defaultActivity =
        status === 'success'
            ? 'Completed'
            : status === 'failure'
                ? raw?.error?.message || 'Stage failed'
                : status === 'blocked'
                    ? 'Blocked by upstream failure'
                    : status === 'skipped'
                        ? 'Skipped'
                        : status === 'running'
                            ? `Running ${STAGE_LABELS[stageId]}...`
                            : 'Waiting';

    const activityPrefix = stageId === 'renderScenes' ? 'Scenes' : stageId === 'generateVoiceover' ? 'Voiceover' : null;
    const upgradedActivity =
        activityPrefix &&
        raw &&
        status === 'running' &&
        totalUnits > 1 &&
        completedUnits > raw.completedUnits
            ? `${activityPrefix} ${completedUnits}/${totalUnits} done (${Math.round(verifiedPct)}%)`
            : raw?.currentActivity || defaultActivity;

    return {
        stageId,
        label: STAGE_LABELS[stageId],
        status,
        measurability,
        weightPct: Math.round(weightPct * 10) / 10,
        ...pcts,
        activeUnitBasePct: raw?.activeUnitBasePct,
        activeUnitSpanPct: raw?.activeUnitSpanPct,
        phaseStartedAt: raw?.phaseStartedAt,
        expectedPhaseDurationMs: raw?.expectedPhaseDurationMs,
        completedUnits,
        totalUnits,
        currentPhase: raw?.currentPhase,
        currentActivity: upgradedActivity,
        provider: raw?.provider,
        fallbackUsed: raw?.fallbackUsed,
        restoredFromCheckpointCount: raw?.restoredFromCheckpointCount,
        units: mergedUnits,
        substeps: raw?.substeps,
        heartbeat,
        startedAt: raw?.startedAt,
        completedAt: raw?.completedAt,
        updatedAt: raw?.updatedAt,
        error: raw?.error,
    };
}

function resetToPending(stage: StageProgressView, activity: string): void {
    stage.status = 'pending';
    stage.verifiedPct = 0;
    stage.estimatedPct = 0;
    stage.displayPct = 0;
    stage.isEstimated = false;
    stage.completedUnits = 0;
    stage.currentPhase = 'pending';
    stage.currentActivity = activity;
}

function applyDependencyBlocking(
    stages: Record<VisibleStageId, StageProgressView>,
    legitimateSkippedStages: Set<VisibleStageId>
): void {
    const failedOrBlocked = (id: VisibleStageId) =>
        stages[id].status === 'failure' || stages[id].status === 'blocked' || stages[id].status === 'cancelled';
    const isNotSucceeded = (id: VisibleStageId) => stages[id].status !== 'success';
    const canBlockOrReset = (id: VisibleStageId) =>
        !legitimateSkippedStages.has(id) && (stages[id].status === 'pending' || stages[id].status === 'skipped');

    if (failedOrBlocked('populateIdeas')) {
        if (canBlockOrReset('generateScript')) {
            stages.generateScript.status = 'blocked';
            stages.generateScript.currentActivity = 'Blocked: Populate Ideas failed';
        }
    } else if (isNotSucceeded('populateIdeas') && stages.generateScript.status === 'skipped') {
        resetToPending(stages.generateScript, 'Waiting for Populate Ideas');
    }

    if (failedOrBlocked('generateScript')) {
        for (const id of ['renderScenes', 'generateVoiceover', 'generateThumbnail', 'assembleLongForm', 'uploadYoutube', 'shortsProcessing'] as VisibleStageId[]) {
            if (canBlockOrReset(id)) {
                stages[id].status = 'blocked';
                stages[id].currentActivity = 'Blocked: Script generation failed';
            }
        }
        return;
    } else if (isNotSucceeded('generateScript')) {
        for (const id of ['renderScenes', 'generateVoiceover', 'generateThumbnail', 'assembleLongForm', 'uploadYoutube', 'shortsProcessing'] as VisibleStageId[]) {
            if (stages[id].status === 'skipped' && !legitimateSkippedStages.has(id)) {
                resetToPending(stages[id], 'Waiting for Script generation');
            }
        }
    }

    // Voice-first DAG: generateVoiceover failure blocks renderScenes, assembleLongForm, and uploadYoutube.
    if (failedOrBlocked('generateVoiceover')) {
        if (canBlockOrReset('renderScenes')) {
            stages.renderScenes.status = 'blocked';
            stages.renderScenes.currentActivity = 'Blocked: Voiceover generation failed';
        }
        if (canBlockOrReset('assembleLongForm')) {
            stages.assembleLongForm.status = 'blocked';
            stages.assembleLongForm.currentActivity = 'Blocked: Voiceover generation failed';
        }
        if (canBlockOrReset('uploadYoutube')) {
            stages.uploadYoutube.status = 'blocked';
            stages.uploadYoutube.currentActivity = 'Blocked: Video assembly cannot run';
        }
    } else if (failedOrBlocked('renderScenes')) {
        if (canBlockOrReset('assembleLongForm')) {
            stages.assembleLongForm.status = 'blocked';
            stages.assembleLongForm.currentActivity = 'Blocked: Scene rendering failed';
        }
        if (canBlockOrReset('uploadYoutube')) {
            stages.uploadYoutube.status = 'blocked';
            stages.uploadYoutube.currentActivity = 'Blocked: Video assembly cannot run';
        }
    } else if (isNotSucceeded('renderScenes') || isNotSucceeded('generateVoiceover')) {
        if (stages.assembleLongForm.status === 'skipped') {
            resetToPending(stages.assembleLongForm, 'Waiting for voiceover and scenes');
        }
        if (stages.uploadYoutube.status === 'skipped') {
            resetToPending(stages.uploadYoutube, 'Waiting for video assembly');
        }
    }

    if (failedOrBlocked('assembleLongForm') && canBlockOrReset('uploadYoutube')) {
        stages.uploadYoutube.status = 'blocked';
        stages.uploadYoutube.currentActivity = 'Blocked: Video assembly failed';
    }

    // Required stages never legitimately terminate as 'skipped' — if not blocked above,
    // convert any stale 'skipped' state (e.g. from an earlier failed attempt before rerun) to 'pending'.
    for (const id of VISIBLE_STAGE_IDS) {
        if (stages[id].status === 'skipped' && !legitimateSkippedStages.has(id)) {
            resetToPending(stages[id], 'Waiting for runner to start');
        }
    }
    // Note: generateThumbnail failure intentionally does NOT block uploadYoutube.
}

export function computePipelineProgress(input: AggregatePipelineInput): PipelineProgressSummary {
    const nowMs = input.nowMs ?? Date.now();
    const records = input.stageRecords || {};
    const legacyJobs = input.legacyJobs || {};
    const sceneCount = Math.max(0, input.expectedScenes ?? (input.sceneUrls?.length || 0));
    const shortsRaw = input.shorts || [];
    const shortsCount = Math.max(0, input.expectedShorts ?? shortsRaw.length);

    const scriptStatus = records.generateScript?.status ?? mapLegacyJobStatus(legacyJobs.generateScript);
    // Only shortsProcessing with 0 shorts has genuinely 0 work; downstream required stages
    // skipped due to upstream failure or stale rerun status must keep their DAG weights.
    const skippedStages = new Set<VisibleStageId>();
    if (scriptStatus === 'success' && (shortsCount === 0 || records.shortsProcessing?.status === 'skipped' || legacyJobs.shortsProcessing === 'skipped')) {
        skippedStages.add('shortsProcessing');
    }

    const weights = computeStageWeights({
        sceneCount: sceneCount || 7,
        shortsCount: scriptStatus === 'success' ? shortsCount : Math.max(3, shortsCount),
        sceneRenderMethod: input.sceneRenderMethod,
        voiceoverProvider: input.voiceoverProvider,
        skippedStages,
    });

    const fallbackUnitsMap: Record<VisibleStageId, { completed: number; total: number; doneIndices?: number[] }> = {
        populateIdeas: { completed: legacyJobs.populateIdeas === 'success' ? 1 : 0, total: 1 },
        generateScript: { completed: legacyJobs.generateScript === 'success' ? 1 : 0, total: 1 },
        renderScenes: {
            completed: input.completedUnitIndices?.renderScenes?.length ?? input.sceneUrls?.length ?? 0,
            total: sceneCount,
            doneIndices: input.completedUnitIndices?.renderScenes,
        },
        generateVoiceover: {
            completed: input.completedUnitIndices?.generateVoiceover?.length ?? input.voiceoverUrls?.length ?? 0,
            total: sceneCount,
            doneIndices: input.completedUnitIndices?.generateVoiceover,
        },
        assembleLongForm: { completed: legacyJobs.assembleLongForm === 'success' ? 1 : 0, total: 1 },
        generateThumbnail: { completed: legacyJobs.generateThumbnail === 'success' ? 1 : 0, total: 1 },
        uploadYoutube: { completed: legacyJobs.uploadYoutube === 'success' ? 1 : 0, total: 1 },
        shortsProcessing: {
            completed: shortsRaw.filter(s => s.status !== 'failure' && (s.status === 'success' || s.youtubeId || s.videoUrl)).length,
            total: shortsCount,
        },
    };

    const stages = {} as Record<VisibleStageId, StageProgressView>;
    for (const stageId of VISIBLE_STAGE_IDS) {
        const legacy = skippedStages.has(stageId) ? 'skipped' : mapLegacyJobStatus(legacyJobs[stageId]);
        stages[stageId] = buildStageView(
            stageId,
            records[stageId],
            legacy,
            fallbackUnitsMap[stageId],
            weights[stageId],
            nowMs
        );
    }

    // Build Shorts aggregate from individual short progress records
    const shortViews = buildShortViews(shortsRaw, stages.shortsProcessing.status, nowMs);
    const shortCompleted = shortViews.filter(s => s.status === 'success').length;
    const shortFailed = shortViews.filter(s => s.status === 'failure').length;
    const shortRunning = shortViews.filter(s => s.status === 'running' || s.status === 'retrying').length;
    const shortPending = Math.max(0, shortViews.length - shortCompleted - shortFailed - shortRunning);

    let shortsVerifiedPct = stages.shortsProcessing.verifiedPct;
    let shortsEstimatedPct = stages.shortsProcessing.estimatedPct;
    let shortsDisplayPct = stages.shortsProcessing.displayPct;

    if (shortViews.length > 0 && !skippedStages.has('shortsProcessing')) {
        shortsVerifiedPct = Math.round(
            (shortViews.reduce((acc, s) => acc + s.verifiedPct, 0) / shortViews.length) * 10
        ) / 10;
        shortsEstimatedPct = Math.round(
            (shortViews.reduce((acc, s) => acc + s.estimatedPct, 0) / shortViews.length) * 10
        ) / 10;
        shortsDisplayPct = Math.min(
            shortCompleted === shortViews.length ? 100 : 99,
            Math.round((shortsVerifiedPct + shortsEstimatedPct) * 10) / 10
        );

        stages.shortsProcessing.verifiedPct = shortsVerifiedPct;
        stages.shortsProcessing.estimatedPct = shortsEstimatedPct;
        stages.shortsProcessing.displayPct = shortsDisplayPct;
        stages.shortsProcessing.isEstimated = shortsEstimatedPct > 0;
        stages.shortsProcessing.completedUnits = shortCompleted;
        stages.shortsProcessing.totalUnits = shortViews.length;

        const runningShortActivities = shortViews
            .filter(s => s.status === 'running' || s.status === 'retrying')
            .map(s => `Short #${s.shortIndex + 1}: ${s.currentActivity}`);
        if (runningShortActivities.length > 0) {
            stages.shortsProcessing.currentActivity = runningShortActivities.slice(0, 2).join(' · ');
        }

        // Keep aggregate shortsProcessing stage running while any individual short is still active
        if (
            shortRunning > 0 &&
            stages.shortsProcessing.status !== 'running' &&
            stages.shortsProcessing.status !== 'retrying'
        ) {
            stages.shortsProcessing.status = 'running';
        }

        // Propagate worst heartbeat among active shorts
        const staleShort = shortViews.find(s => s.heartbeat.state === 'stale');
        if (staleShort) {
            stages.shortsProcessing.heartbeat = staleShort.heartbeat;
        } else {
            const latestBeat = shortViews
                .map(s => s.heartbeat.lastBeatAt)
                .filter((x): x is string => Boolean(x))
                .sort()
                .pop();
            if (latestBeat && (!stages.shortsProcessing.heartbeat.lastBeatAt || latestBeat > stages.shortsProcessing.heartbeat.lastBeatAt)) {
                stages.shortsProcessing.heartbeat = evaluateHeartbeat(
                    latestBeat,
                    DEFAULT_STALE_MS,
                    stages.shortsProcessing.status,
                    nowMs
                );
            }
        }
    }

    // Apply upstream dependency blocking and clear stale downstream 'skipped' states
    applyDependencyBlocking(stages, skippedStages);

    // Internal-only stages (not counted in the 8 visible stages or 100% weight)
    const internalStages: Partial<Record<InternalStageId, StageProgressView>> = {};
    for (const intId of ['pipelineSettings', 'linkShorts'] as InternalStageId[]) {
        if (records[intId] || legacyJobs[intId]) {
            internalStages[intId] = buildStageView(
                intId,
                records[intId],
                mapLegacyJobStatus(legacyJobs[intId]),
                { completed: 0, total: 1 },
                0,
                nowMs
            );
        }
    }

    // Aggregate overall pipeline progress across the 8 weighted visible stages
    let overallVerified = 0;
    let overallEstimated = 0;
    let completedStages = 0;
    let runningStages = 0;
    let pendingStages = 0;
    let failedStages = 0;
    let blockedStages = 0;
    let skippedStagesCount = 0;
    const activeActivities: string[] = [];
    const staleStages: string[] = [];

    for (const id of VISIBLE_STAGE_IDS) {
        const s = stages[id];
        overallVerified += (s.weightPct * s.verifiedPct) / 100;
        overallEstimated += (s.weightPct * s.estimatedPct) / 100;

        if (s.status === 'success') completedStages++;
        else if (s.status === 'running' || s.status === 'retrying') {
            runningStages++;
            activeActivities.push(`${s.label}: ${s.currentActivity}`);
        } else if (s.status === 'failure' || s.status === 'cancelled') failedStages++;
        else if (s.status === 'blocked') blockedStages++;
        else if (s.status === 'skipped') skippedStagesCount++;
        else pendingStages++;

        if (s.heartbeat.state === 'stale') {
            staleStages.push(s.label);
        }
    }

    const linkShortsStatus = internalStages.linkShorts?.status;
    const linkShortsActive =
        linkShortsStatus === 'running' ||
        linkShortsStatus === 'retrying' ||
        (!skippedStages.has('shortsProcessing') &&
            stages.uploadYoutube.status === 'success' &&
            stages.shortsProcessing.status === 'success' &&
            input.overallStatusRaw === 'running' &&
            linkShortsStatus !== 'success' &&
            linkShortsStatus !== 'failure' &&
            linkShortsStatus !== 'skipped');

    if (linkShortsActive) {
        activeActivities.push(
            internalStages.linkShorts?.currentActivity
                ? `Link Shorts: ${internalStages.linkShorts.currentActivity}`
                : 'Link Shorts: Linking shorts to long-form video...'
        );
    }

    const allVisibleDone = completedStages + skippedStagesCount === VISIBLE_STAGE_IDS.length;
    const allDone = allVisibleDone && !linkShortsActive && input.overallStatusRaw !== 'running';
    const verifiedRounded = allDone ? 100 : Math.min(99, Math.round(overallVerified * 10) / 10);
    const estimatedRounded = allDone ? 0 : Math.round(overallEstimated * 10) / 10;
    const displayRounded = allDone
        ? 100
        : Math.min(99, Math.round((verifiedRounded + estimatedRounded) * 10) / 10);

    const hasNothingLeftToRun =
        runningStages === 0 && pendingStages === 0 && !linkShortsActive;
    let overallStatus: PipelineProgressSummary['overallStatus'] = 'success';
    if (runningStages > 0 || linkShortsActive || (input.overallStatusRaw === 'running' && !(failedStages > 0 && hasNothingLeftToRun))) {
        overallStatus = 'running';
    } else if (failedStages > 0 || input.overallStatusRaw === 'failure') {
        const onlyNonBlockingFailed =
            failedStages === 1 &&
            stages.generateThumbnail.status === 'failure' &&
            stages.uploadYoutube.status === 'success';
        overallStatus = onlyNonBlockingFailed ? 'partial_failure' : 'failure';
    }

    const timestamps = [
        input.ranAt,
        ...VISIBLE_STAGE_IDS.map(id => stages[id].updatedAt || stages[id].heartbeat.lastBeatAt),
        ...shortViews.map(s => s.heartbeat.lastBeatAt),
    ].filter((t): t is string => Boolean(t));
    const lastUpdatedAt = timestamps.sort().pop() || new Date(nowMs).toISOString();

    return {
        runId: input.runId,
        attempt: input.attempt,
        videoId: input.videoId,
        videoTitle: input.videoTitle,
        overallStatus,
        overall: {
            verifiedPct: verifiedRounded,
            estimatedPct: estimatedRounded,
            displayPct: displayRounded,
            completedStages,
            runningStages,
            pendingStages,
            failedStages,
            blockedStages,
            skippedStages: skippedStagesCount,
            totalStages: VISIBLE_STAGE_IDS.length,
            activeActivities,
            hasStaleWorker: staleStages.length > 0,
            staleStages,
            lastUpdatedAt,
        },
        stages,
        internalStages,
        shortsProgress: {
            completed: shortCompleted,
            running: shortRunning,
            failed: shortFailed,
            pending: shortPending,
            total: shortViews.length,
            verifiedPct: shortsVerifiedPct,
            estimatedPct: shortsEstimatedPct,
            displayPct: shortsDisplayPct,
            items: shortViews,
        },
    };
}
