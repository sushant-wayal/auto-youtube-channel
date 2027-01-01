export interface ShortEntry {
    shortIndex?: number;
    shortId?: string;
    youtubeId?: string;
    videoUrl?: string;
    scheduledPublishTime?: string;
    rank?: number;
    caption?: string;
    hook?: string;
    status?: string;
    error?: string;
    instagramStatus?: 'queued' | 'publishing' | 'published' | 'failed';
    instagramMediaId?: string;
    instagramPermalink?: string;
    instagramPublishedAt?: string;
    instagramError?: string;
    [key: string]: any;
}

/** Returns true when a short entry represents a completed upload/render rather than in-progress or failed state. */
export function isShortSuccess(entry: ShortEntry | null | undefined): boolean {
    return Boolean(entry && entry.status !== 'failure' && (entry.status === 'success' || entry.youtubeId || entry.videoUrl));
}

/** Deduplicates short entries by shortIndex while preserving completed results over non-success duplicates. */
export function deduplicateShorts<T extends ShortEntry>(entries: T[]): { shorts: T[]; shortsByIndex: Map<number, T> } {
    const shortsByIndex = new Map<number, T>();
    for (const entry of entries) {
        const idx = entry?.shortIndex;
        if (idx === undefined || idx === null) continue;
        const existing = shortsByIndex.get(idx);
        if (!existing || !isShortSuccess(existing) || isShortSuccess(entry)) {
            shortsByIndex.set(idx, entry);
        }
    }
    const shorts = Array.from(shortsByIndex.values()).sort((a, b) => (a.shortIndex ?? 0) - (b.shortIndex ?? 0));
    return { shorts, shortsByIndex };
}

export interface ResolveShortsStateInput {
    rawJobStatus: string | null | undefined;
    overallStatus: string | null | undefined;
    generateScriptStatus: string | null | undefined;
    hasScriptData: boolean;
    ranAt?: string | null;
    videoId?: string | null;
    shorts: ShortEntry[];
    shortsByIndex: Map<number, ShortEntry>;
    expectedShortsCount: number;
    shortHooks: string[];
    shortCaptions: string[];
    parsedScriptData: any;
    nowMs?: number;
}

/**
 * Resolves aggregate `shortsProcessing` job status and per-short slot statuses so
 * incomplete shorts stay `running` even when another short has already failed.
 */
export function resolveShortsState(input: ResolveShortsStateInput): {
    computedShortsProcessing: string | null;
    shouldPersistJobStatus: boolean;
    enhancedShorts: ShortEntry[];
} {
    const {
        rawJobStatus,
        overallStatus,
        generateScriptStatus,
        hasScriptData,
        ranAt,
        videoId,
        shorts,
        shortsByIndex,
        expectedShortsCount,
        shortHooks,
        shortCaptions,
        parsedScriptData,
        nowMs = Date.now(),
    } = input;

    let computedShortsProcessing: string | null = rawJobStatus ?? null;
    let shouldPersistJobStatus = false;

    if (!computedShortsProcessing || computedShortsProcessing === 'pending') {
        if (expectedShortsCount > 0 && hasScriptData) {
            const hasRunningShort = shorts.some(s => s.status === 'running' || s.status === 'pending');
            const ranAtTime = ranAt ? new Date(ranAt).getTime() : 0;
            const ageMinutes = ranAtTime > 0 ? (nowMs - ranAtTime) / (60 * 1000) : 0;
            const isOverallTerminal = overallStatus === 'success' || overallStatus === 'failure';

            if (isOverallTerminal || ageMinutes > 65) {
                if (shorts.length < expectedShortsCount || hasRunningShort) {
                    computedShortsProcessing = 'failure';
                } else {
                    const hasFailed = shorts.some(s => s.status === 'failure' || (!s.youtubeId && !s.videoUrl));
                    computedShortsProcessing = hasFailed ? 'failure' : 'success';
                }
            } else if (shorts.length === 0) {
                if (generateScriptStatus === 'success') {
                    computedShortsProcessing = 'running';
                }
            } else if (shorts.length < expectedShortsCount || hasRunningShort) {
                // Keep aggregate status running while any short has not completed yet.
                computedShortsProcessing = 'running';
            } else {
                const hasFailed = shorts.some(s => s.status === 'failure' || (!s.youtubeId && !s.videoUrl));
                computedShortsProcessing = hasFailed ? 'failure' : 'success';
            }

            shouldPersistJobStatus = Boolean(computedShortsProcessing && computedShortsProcessing !== rawJobStatus);
        }
    }

    const totalShortsSlots = expectedShortsCount > 0
        ? expectedShortsCount
        : (shorts.length > 0 ? Math.max(...shorts.map(s => (s.shortIndex ?? 0) + 1)) : 0);

    const isFinished = computedShortsProcessing === 'failure' || computedShortsProcessing === 'success';

    const enhancedShorts: ShortEntry[] = Array.from({ length: totalShortsSlots }, (_, idx) => {
        const existing = shortsByIndex.get(idx);
        const caption = existing?.caption || shortCaptions[idx] || parsedScriptData?.shorts?.[idx]?.instagramCaption || parsedScriptData?.script?.shorts?.[idx]?.instagramCaption || '';
        const hook = shortHooks[idx] || parsedScriptData?.shorts?.[idx]?.hook || parsedScriptData?.script?.shorts?.[idx]?.hook || '';

        if (existing && (existing.youtubeId || existing.videoUrl)) {
            return {
                ...existing,
                shortIndex: idx,
                status: existing.status || 'success',
                caption,
                hook,
            };
        }

        if (existing && existing.status === 'failure') {
            return {
                ...existing,
                shortIndex: idx,
                status: 'failure',
                error: existing.error || 'Short processing failed',
                caption,
                hook,
            };
        }

        if (existing && existing.status === 'running' && !isFinished) {
            return {
                ...existing,
                shortIndex: idx,
                status: 'running',
                caption,
                hook,
            };
        }

        // Missing or unfinished slot: show running while shorts are active, failure only once aggregate job finished.
        return {
            shortIndex: idx,
            shortId: `${videoId || 'video'}-short-${idx}`,
            youtubeId: '',
            videoUrl: '',
            status: isFinished ? 'failure' : (computedShortsProcessing === 'running' ? 'running' : 'pending'),
            error: isFinished ? 'Short generation failed during processing' : undefined,
            caption,
            hook,
        };
    });

    return {
        computedShortsProcessing,
        shouldPersistJobStatus,
        enhancedShorts,
    };
}
