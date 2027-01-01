export interface RetentionPoint {
    elapsedRatio: number; // 0.0 .. 1.0
    watchRatio: number;   // audienceWatchRatio (0.0 .. 1.0+)
}

export interface VideoRetentionInput {
    videoId: string;
    title: string;
    views: number;
    isShort: boolean;
    hookStyle?: string;
    format?: string;
    curiosityAngle?: string;
    averageViewPercentage: number;
    curve: RetentionPoint[];
    sceneCount?: number;
    sceneTitles?: string[];
    sceneDurations?: number[];
    introOffsetSec?: number;
    weakestCritique?: string;
}

export interface BucketPerfStat {
    avgRetention: number;
    count: number;
}

export interface RetentionSummary {
    analyzedCount: number;
    skippedLowViewsCount: number;
    text: string;
    worstDropZone?: string;
    worstScenePattern?: string;
    bestHookStyle?: string;
    worstHookStyle?: string;
    hookStyleStats?: Record<string, BucketPerfStat>;
    bestFormat?: string;
    worstFormat?: string;
    formatStats?: Record<string, BucketPerfStat>;
    bestAngle?: string;
    worstAngle?: string;
    angleStats?: Record<string, BucketPerfStat>;
}

export const DEFAULT_MIN_VIEWS_FOR_RETENTION = 50;
export const MIN_SAMPLES_TO_COMPARE = 2;

function zoneLabel(ratio: number): string {
    if (ratio < 0.15) return 'opening (0-15%)';
    if (ratio < 0.45) return 'early payoff (15-45%)';
    if (ratio < 0.80) return 'middle levels (45-80%)';
    return 'ending (80-100%)';
}

export function findLargestDrop(curve: RetentionPoint[]): { fromRatio: number; drop: number } | null {
    if (curve.length < 2) return null;
    const sorted = [...curve].sort((a, b) => a.elapsedRatio - b.elapsedRatio);
    let worst = { fromRatio: sorted[0].elapsedRatio, drop: 0 };
    for (let i = 1; i < sorted.length; i++) {
        const delta = sorted[i - 1].watchRatio - sorted[i].watchRatio;
        if (delta > worst.drop) {
            worst = { fromRatio: sorted[i - 1].elapsedRatio, drop: delta };
        }
    }
    return worst.drop > 0 ? worst : null;
}

/** Map a retention curve elapsed ratio (0..1) onto the exact scene index/title using measured durations. */
export function mapDropRatioToScene(
    fromRatio: number,
    sceneDurations?: number[],
    sceneTitles?: string[],
    introOffsetSec: number = 0,
): { sceneIndex: number; sceneLabel: string } | null {
    if (!Array.isArray(sceneDurations) || sceneDurations.length === 0) return null;
    const validDurs = sceneDurations.map(d => (Number.isFinite(d) && d > 0 ? d : 0));
    const scenesTotal = validDurs.reduce((a, b) => a + b, 0);
    if (scenesTotal <= 0) return null;

    const totalSec = scenesTotal + Math.max(0, introOffsetSec);
    const dropSec = Math.max(0, Math.min(1, fromRatio)) * totalSec;
    if (dropSec < Math.max(0, introOffsetSec)) {
        return { sceneIndex: -1, sceneLabel: 'intro' };
    }

    let cursor = Math.max(0, introOffsetSec);
    for (let i = 0; i < validDurs.length; i++) {
        cursor += validDurs[i];
        if (dropSec <= cursor || i === validDurs.length - 1) {
            const title = sceneTitles?.[i]?.trim();
            return {
                sceneIndex: i,
                sceneLabel: title ? `scene-${i + 1} ("${title.slice(0, 42)}")` : `scene-${i + 1}`,
            };
        }
    }
    return null;
}

function aggregateRetentionBuckets(
    videos: VideoRetentionInput[],
    keyFn: (v: VideoRetentionInput) => string | undefined,
): { stats: Record<string, BucketPerfStat>; best?: string; worst?: string } {
    const buckets = new Map<string, number[]>();
    for (const v of videos) {
        const key = keyFn(v)?.trim();
        if (!key || key === 'unknown') continue;
        const arr = buckets.get(key) || [];
        arr.push(v.averageViewPercentage);
        buckets.set(key, arr);
    }

    const stats: Record<string, BucketPerfStat> = {};
    for (const [k, vals] of buckets.entries()) {
        stats[k] = {
            avgRetention: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10,
            count: vals.length,
        };
    }

    // Require >= 2 videos per bucket before declaring winners/losers so single-video flukes never steer generation.
    const comparable = Object.entries(stats)
        .filter(([, s]) => s.count >= MIN_SAMPLES_TO_COMPARE)
        .sort((a, b) => b[1].avgRetention - a[1].avgRetention);

    if (comparable.length >= 2) {
        return { stats, best: comparable[0][0], worst: comparable[comparable.length - 1][0] };
    }
    if (comparable.length === 1) {
        return { stats, best: comparable[0][0] };
    }
    return { stats };
}

/**
 * Summarize what lost viewers and what held them across sufficiently viewed videos.
 * Ignores videos below minViews so small-sample noise never biases the next script.
 */
export function buildRetentionFeedbackSummary(
    videos: VideoRetentionInput[],
    minViews: number = DEFAULT_MIN_VIEWS_FOR_RETENTION,
): RetentionSummary {
    const eligible = videos.filter(v => v.views >= minViews);
    const skippedLowViewsCount = videos.length - eligible.length;

    if (eligible.length === 0) {
        return { analyzedCount: 0, skippedLowViewsCount, text: '' };
    }

    const longForm = eligible.filter(v => !v.isShort);
    const shorts = eligible.filter(v => v.isShort);
    const notes: string[] = [];

    let worstDropZone: string | undefined;
    let worstScenePattern: string | undefined;
    let bestFormat: string | undefined;
    let worstFormat: string | undefined;
    let formatStats: Record<string, BucketPerfStat> | undefined;
    let bestAngle: string | undefined;
    let worstAngle: string | undefined;
    let angleStats: Record<string, BucketPerfStat> | undefined;

    if (longForm.length > 0) {
        const zoneCounts = new Map<string, number>();
        const sceneIdxCounts = new Map<string, number>();
        let mappedCount = 0;

        for (const v of longForm) {
            const drop = findLargestDrop(v.curve);
            if (!drop) continue;
            const zone = zoneLabel(drop.fromRatio);
            zoneCounts.set(zone, (zoneCounts.get(zone) || 0) + 1);

            const mapped = mapDropRatioToScene(drop.fromRatio, v.sceneDurations, v.sceneTitles, v.introOffsetSec);
            if (mapped) {
                mappedCount++;
                const bucket = mapped.sceneIndex < 0 ? 'intro' : `scene-${mapped.sceneIndex + 1}`;
                sceneIdxCounts.set(bucket, (sceneIdxCounts.get(bucket) || 0) + 1);
            }
        }

        const sortedZones = Array.from(zoneCounts.entries()).sort((a, b) => b[1] - a[1]);
        if (sortedZones.length > 0) {
            worstDropZone = sortedZones[0][0];
            notes.push(`Lost viewers most often in ${worstDropZone} (${sortedZones[0][1]}/${longForm.length} videos).`);
        }

        const sortedScenes = Array.from(sceneIdxCounts.entries()).sort((a, b) => b[1] - a[1]);
        if (sortedScenes.length > 0 && mappedCount >= 2) {
            worstScenePattern = `${sortedScenes[0][0]} (${sortedScenes[0][1]}/${mappedCount} mapped drops)`;
            notes.push(`Steepest mapped drop-off repeats at ${worstScenePattern}; tighten transition and payoff there.`);
        }

        const bestLong = [...longForm].sort((a, b) => b.averageViewPercentage - a.averageViewPercentage)[0];
        if (bestLong) {
            notes.push(`Best long-form retention (${Math.round(bestLong.averageViewPercentage)}%): "${bestLong.title.slice(0, 60)}".`);
        }

        const fmtAgg = aggregateRetentionBuckets(longForm, v => v.format);
        if (Object.keys(fmtAgg.stats).length > 0) formatStats = fmtAgg.stats;
        bestFormat = fmtAgg.best;
        worstFormat = fmtAgg.worst;
        if (bestFormat && worstFormat) {
            notes.push(`Best format: "${bestFormat}" (${Math.round(fmtAgg.stats[bestFormat].avgRetention)}% avg); weakest: "${worstFormat}" (${Math.round(fmtAgg.stats[worstFormat].avgRetention)}%).`);
        }

        const angleAgg = aggregateRetentionBuckets(longForm, v => v.curiosityAngle);
        if (Object.keys(angleAgg.stats).length > 0) angleStats = angleAgg.stats;
        bestAngle = angleAgg.best;
        worstAngle = angleAgg.worst;
        if (bestAngle && worstAngle) {
            notes.push(`Best curiosity angle: "${bestAngle}" (${Math.round(angleAgg.stats[bestAngle].avgRetention)}% avg); weakest: "${worstAngle}" (${Math.round(angleAgg.stats[worstAngle].avgRetention)}%).`);
        }
    }

    const hookAgg = aggregateRetentionBuckets(shorts, v => v.hookStyle);
    const hookStyleStats = Object.keys(hookAgg.stats).length > 0 ? hookAgg.stats : undefined;
    const bestHookStyle = hookAgg.best;
    const worstHookStyle = hookAgg.worst;
    if (bestHookStyle && worstHookStyle) {
        notes.push(`Held Shorts viewers best with "${bestHookStyle}" (${Math.round(hookAgg.stats[bestHookStyle].avgRetention)}% avg, n=${hookAgg.stats[bestHookStyle].count}); weakest was "${worstHookStyle}" (${Math.round(hookAgg.stats[worstHookStyle].avgRetention)}%, n=${hookAgg.stats[worstHookStyle].count}).`);
    } else if (bestHookStyle) {
        notes.push(`Shorts hook style "${bestHookStyle}" averaged ${Math.round(hookAgg.stats[bestHookStyle].avgRetention)}% retention (n=${hookAgg.stats[bestHookStyle].count}).`);
    }

    return {
        analyzedCount: eligible.length,
        skippedLowViewsCount,
        text: notes.join(' ').slice(0, 800),
        worstDropZone,
        worstScenePattern,
        bestHookStyle,
        worstHookStyle,
        hookStyleStats,
        bestFormat,
        worstFormat,
        formatStats,
        bestAngle,
        worstAngle,
        angleStats,
    };
}
