export type VisibleStageId =
    | 'populateIdeas'
    | 'generateScript'
    | 'renderScenes'
    | 'generateVoiceover'
    | 'assembleLongForm'
    | 'generateThumbnail'
    | 'uploadYoutube'
    | 'shortsProcessing';

export type InternalStageId = 'pipelineSettings' | 'linkShorts';
export type StageId = VisibleStageId | InternalStageId;

export const VISIBLE_STAGE_IDS: readonly VisibleStageId[] = [
    'populateIdeas',
    'generateScript',
    'renderScenes',
    'generateVoiceover',
    'assembleLongForm',
    'generateThumbnail',
    'uploadYoutube',
    'shortsProcessing',
] as const;

export const STAGE_LABELS: Record<StageId, string> = {
    pipelineSettings: 'Resolve Settings',
    populateIdeas: 'Populate Ideas',
    generateScript: 'Generate Script',
    renderScenes: 'Render Scenes',
    generateVoiceover: 'Generate Voiceover',
    assembleLongForm: 'Assemble Video',
    generateThumbnail: 'Generate Thumbnail',
    uploadYoutube: 'Upload to YouTube',
    shortsProcessing: 'Shorts Processing',
    linkShorts: 'Link Shorts',
};

export type StageStatus =
    | 'pending'
    | 'running'
    | 'success'
    | 'failure'
    | 'skipped'
    | 'blocked'
    | 'retrying'
    | 'cancelled';

export type MeasurabilityKind = 'direct' | 'partial' | 'opaque' | 'unpredictable';

export interface StageErrorInfo {
    message: string;
    code?: string;
    retryable: boolean;
    attempt: number;
}

export interface SubstepProgress {
    id: string;
    label: string;
    status: StageStatus;
    verifiedPct: number;
    detail?: string;
    error?: string;
}

export interface UnitProgress {
    index: number;
    id: string;
    status: StageStatus;
    phase?: string;
    verifiedPct: number;
    detail?: string;
    url?: string;
    provider?: string;
    fromCheckpoint?: boolean;
    error?: string;
}

export interface RawStageProgressRecord {
    stageId: StageId;
    runId: string;
    attempt: number;
    seq: number;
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
    heartbeatAt: string;
    staleAfterMs: number;
    startedAt?: string;
    completedAt?: string;
    updatedAt: string;
    error?: StageErrorInfo;
}

export interface RawShortProgressRecord {
    shortIndex: number;
    shortId: string;
    runId?: string;
    attempt?: number;
    seq?: number;
    status: StageStatus;
    verifiedPct?: number;
    activeUnitBasePct?: number;
    activeUnitSpanPct?: number;
    phaseStartedAt?: string;
    expectedPhaseDurationMs?: number;
    currentPhase?: string;
    currentActivity?: string;
    provider?: string;
    fallbackUsed?: boolean;
    substeps?: SubstepProgress[];
    heartbeatAt?: string;
    staleAfterMs?: number;
    startedAt?: string;
    completedAt?: string;
    updatedAt?: string;
    youtubeId?: string;
    videoUrl?: string;
    scheduledPublishTime?: string;
    rank?: number;
    caption?: string;
    hook?: string;
    error?: string;
    errorRetryable?: boolean;
}

export interface HeartbeatStatus {
    lastBeatAt: string | null;
    ageMs: number | null;
    staleAfterMs: number;
    state: 'alive' | 'stale' | 'unknown';
}

export interface StageProgressView {
    stageId: StageId;
    label: string;
    status: StageStatus;
    measurability: MeasurabilityKind;
    weightPct: number;
    verifiedPct: number;
    estimatedPct: number;
    displayPct: number;
    isEstimated: boolean;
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
    heartbeat: HeartbeatStatus;
    startedAt?: string;
    completedAt?: string;
    updatedAt?: string;
    error?: StageErrorInfo;
}

export interface ShortProgressView {
    shortIndex: number;
    shortId: string;
    hook?: string;
    caption?: string;
    status: StageStatus;
    verifiedPct: number;
    estimatedPct: number;
    displayPct: number;
    isEstimated: boolean;
    activeUnitBasePct?: number;
    activeUnitSpanPct?: number;
    phaseStartedAt?: string;
    expectedPhaseDurationMs?: number;
    currentPhase?: string;
    currentActivity: string;
    provider?: string;
    fallbackUsed?: boolean;
    substeps?: SubstepProgress[];
    heartbeat: HeartbeatStatus;
    youtubeId?: string;
    videoUrl?: string;
    scheduledPublishTime?: string;
    rank?: number;
    startedAt?: string;
    completedAt?: string;
    error?: string;
    errorRetryable?: boolean;
}

export interface PipelineProgressSummary {
    runId: string;
    attempt: number;
    videoId: string;
    videoTitle: string;
    overallStatus: 'running' | 'success' | 'failure' | 'partial_failure';
    overall: {
        verifiedPct: number;
        estimatedPct: number;
        displayPct: number;
        completedStages: number;
        runningStages: number;
        pendingStages: number;
        failedStages: number;
        blockedStages: number;
        skippedStages: number;
        totalStages: number;
        activeActivities: string[];
        hasStaleWorker: boolean;
        staleStages: string[];
        lastUpdatedAt: string;
    };
    stages: Record<VisibleStageId, StageProgressView>;
    internalStages: Partial<Record<InternalStageId, StageProgressView>>;
    shortsProgress: {
        completed: number;
        running: number;
        failed: number;
        pending: number;
        total: number;
        verifiedPct: number;
        estimatedPct: number;
        displayPct: number;
        items: ShortProgressView[];
    };
}
