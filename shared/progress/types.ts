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
    'generateVoiceover',
    'renderScenes',
    'assembleLongForm',
    'generateThumbnail',
    'uploadYoutube',
    'shortsProcessing',
] as const;

export const INTERNAL_STAGE_IDS: readonly InternalStageId[] = [
    'pipelineSettings',
    'linkShorts',
] as const;

export const ALL_STAGE_IDS: readonly StageId[] = [
    ...INTERNAL_STAGE_IDS,
    ...VISIBLE_STAGE_IDS,
] as const;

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

export interface StageProgressRecord {
    stageId: StageId;
    runId: string;
    attempt: number;
    seq: number;
    status: StageStatus;
    measurability: MeasurabilityKind;
    verifiedPct: number;
    /** Verified % baseline before the currently active opaque phase began. */
    activeUnitBasePct?: number;
    /** Percentage points of this stage spanned by the currently active phase. */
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

export interface ShortProgressRecord {
    shortIndex: number;
    shortId: string;
    runId: string;
    attempt: number;
    seq: number;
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
    heartbeatAt: string;
    staleAfterMs: number;
    startedAt?: string;
    completedAt?: string;
    updatedAt: string;
    youtubeId?: string;
    videoUrl?: string;
    scheduledPublishTime?: string;
    rank?: number;
    caption?: string;
    hook?: string;
    error?: string;
    errorRetryable?: boolean;
}

export interface CheckpointEntry {
    url?: string;
    timing?: number;
    animationStopTime?: number;
    soundEvents?: unknown[];
    provider?: string;
    textHash?: string;
    duration?: number;
    youtubeId?: string;
    thumbnailSet?: boolean;
    playlistAdded?: boolean;
    attempt: number;
    validatedAt: string;
    extra?: Record<string, unknown>;
}
