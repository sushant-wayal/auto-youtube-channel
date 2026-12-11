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
    shorts?: RawShortProgressRecord[];
    nowMs?: number;
}

const DEFAULT_STALE_MS = 90_000;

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
        renderScenes: Math.max(12, S * (isAiRender ? 5 : 3.5)),
        generateVoiceover: Math.max(10, S * (isF5Vo ? 3.5 : 2.5)),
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
    fallbackUnits: { completed: number; total: number },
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

    let verifiedPct = raw?.verifiedPct ?? 0;
    if (!raw) {
        if (status === 'success') verifiedPct = 100;
        else if (fallbackUnits.total > 0 && fallbackUnits.completed > 0) {
            verifiedPct = Math.min(95, (fallbackUnits.completed / fallbackUnits.total) * 100);
        }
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

    return {
        stageId,
        label: STAGE_LABELS[stageId],
        status,
        measurability,
        weightPct: Math.round(weightPct * 10) / 10,
        ...pcts,
        completedUnits: raw?.completedUnits ?? (status === 'success' ? Math.max(1, fallbackUnits.total) : fallbackUnits.completed),
        totalUnits: raw?.totalUnits ?? fallbackUnits.total,
        currentPhase: raw?.currentPhase,
        currentActivity: raw?.currentActivity || defaultActivity,
        provider: raw?.provider,
        fallbackUsed: raw?.fallbackUsed,
        restoredFromCheckpointCount: raw?.restoredFromCheckpointCount,
        units: raw?.units,
        substeps: raw?.substeps,
        heartbeat,
        startedAt: raw?.startedAt,
        completedAt: raw?.completedAt,
        updatedAt: raw?.updatedAt,
        error: raw?.error,
    };
}

function applyDependencyBlocking(
    stages: Record<VisibleStageId, StageProgressView>
): void {
    const failedOrBlocked = (id: VisibleStageId) =>
        stages[id].status === 'failure' || stages[id].status === 'blocked' || stages[id].status === 'cancelled';

    if (failedOrBlocked('populateIdeas')) {
        if (stages.generateScript.status === 'pending') {
            stages.generateScript.status = 'blocked';
            stages.generateScript.currentActivity = 'Blocked: Populate Ideas failed';
        }
    }

    if (failedOrBlocked('generateScript')) {
        for (const id of ['renderScenes', 'generateVoiceover', 'generateThumbnail', 'assembleLongForm', 'uploadYoutube', 'shortsProcessing'] as VisibleStageId[]) {
            if (stages[id].status === 'pending') {
                stages[id].status = 'blocked';
                stages[id].currentActivity = 'Blocked: Script generation failed';
            }
        }
        return;
    }

    if (failedOrBlocked('renderScenes') || failedOrBlocked('generateVoiceover')) {
        if (stages.assembleLongForm.status === 'pending') {
            stages.assembleLongForm.status = 'blocked';
            stages.assembleLongForm.currentActivity = failedOrBlocked('renderScenes')
                ? 'Blocked: Scene rendering failed'
                : 'Blocked: Voiceover generation failed';
        }
        if (stages.uploadYoutube.status === 'pending') {
            stages.uploadYoutube.status = 'blocked';
            stages.uploadYoutube.currentActivity = 'Blocked: Video assembly cannot run';
        }
    }

    if (failedOrBlocked('assembleLongForm') && stages.uploadYoutube.status === 'pending') {
        stages.uploadYoutube.status = 'blocked';
        stages.uploadYoutube.currentActivity = 'Blocked: Video assembly failed';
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
    const skippedStages = new Set<VisibleStageId>();
    if (scriptStatus === 'success' && shortsCount === 0) {
        skippedStages.add('shortsProcessing');
    }
    for (const id of VISIBLE_STAGE_IDS) {
        if (records[id]?.status === 'skipped' || legacyJobs[id] === 'skipped') {
            skippedStages.add(id);
        }
    }

    const weights = computeStageWeights({
        sceneCount: sceneCount || 7,
        shortsCount: scriptStatus === 'success' ? shortsCount : Math.max(3, shortsCount),
        sceneRenderMethod: input.sceneRenderMethod,
        voiceoverProvider: input.voiceoverProvider,
        skippedStages,
    });

    const fallbackUnitsMap: Record<VisibleStageId, { completed: number; total: number }> = {
        populateIdeas: { completed: legacyJobs.populateIdeas === 'success' ? 1 : 0, total: 1 },
        generateScript: { completed: legacyJobs.generateScript === 'success' ? 1 : 0, total: 1 },
        renderScenes: { completed: input.sceneUrls?.length ?? 0, total: sceneCount },
        generateVoiceover: { completed: input.voiceoverUrls?.length ?? 0, total: sceneCount },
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

    // Apply upstream dependency blocking after building base views
    applyDependencyBlocking(stages);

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

    const allDone = completedStages + skippedStagesCount === VISIBLE_STAGE_IDS.length;
    const verifiedRounded = allDone ? 100 : Math.min(99.9, Math.round(overallVerified * 10) / 10);
    const estimatedRounded = allDone ? 0 : Math.round(overallEstimated * 10) / 10;
    const displayRounded = allDone
        ? 100
        : Math.min(99, Math.round((verifiedRounded + estimatedRounded) * 10) / 10);

    let overallStatus: PipelineProgressSummary['overallStatus'] = 'success';
    if (runningStages > 0 || input.overallStatusRaw === 'running') {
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
