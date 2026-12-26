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
    averageViewPercentage: number;
    curve: RetentionPoint[];
    sceneCount?: number;
}

export interface RetentionSummary {
    analyzedCount: number;
    skippedLowViewsCount: number;
    text: string;
    worstDropZone?: string;
    bestHookStyle?: string;
    worstHookStyle?: string;
}

export const DEFAULT_MIN_VIEWS_FOR_RETENTION = 50;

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

    // Long-form drop-off zones
    let worstDropZone: string | undefined;
    if (longForm.length > 0) {
        const zoneCounts = new Map<string, number>();
        for (const v of longForm) {
            const drop = findLargestDrop(v.curve);
            if (!drop) continue;
            const zone = zoneLabel(drop.fromRatio);
            zoneCounts.set(zone, (zoneCounts.get(zone) || 0) + 1);
        }
        const sortedZones = Array.from(zoneCounts.entries()).sort((a, b) => b[1] - a[1]);
        if (sortedZones.length > 0) {
            worstDropZone = sortedZones[0][0];
            notes.push(`Lost viewers most often in ${worstDropZone} (${sortedZones[0][1]}/${longForm.length} videos).`);
        }

        const bestLong = [...longForm].sort((a, b) => b.averageViewPercentage - a.averageViewPercentage)[0];
        if (bestLong) {
            notes.push(`Best long-form retention (${Math.round(bestLong.averageViewPercentage)}%): "${bestLong.title.slice(0, 60)}".`);
        }
    }

    // Shorts hook style performance
    let bestHookStyle: string | undefined;
    let worstHookStyle: string | undefined;
    const styleBuckets = new Map<string, number[]>();
    for (const s of shorts) {
        if (!s.hookStyle || s.hookStyle === 'unknown') continue;
        const arr = styleBuckets.get(s.hookStyle) || [];
        arr.push(s.averageViewPercentage);
        styleBuckets.set(s.hookStyle, arr);
    }
    const styleAvgs = Array.from(styleBuckets.entries())
        .map(([style, vals]) => ({ style, avg: vals.reduce((a, b) => a + b, 0) / vals.length, n: vals.length }))
        .sort((a, b) => b.avg - a.avg);
    if (styleAvgs.length >= 2) {
        bestHookStyle = styleAvgs[0].style;
        worstHookStyle = styleAvgs[styleAvgs.length - 1].style;
        notes.push(`Held Shorts viewers best with "${bestHookStyle}" (${Math.round(styleAvgs[0].avg)}% avg); weakest was "${worstHookStyle}" (${Math.round(styleAvgs[styleAvgs.length - 1].avg)}%).`);
    } else if (styleAvgs.length === 1) {
        bestHookStyle = styleAvgs[0].style;
        notes.push(`Shorts hook style "${bestHookStyle}" averaged ${Math.round(styleAvgs[0].avg)}% retention.`);
    }

    return {
        analyzedCount: eligible.length,
        skippedLowViewsCount,
        text: notes.join(' ').slice(0, 600),
        worstDropZone,
        bestHookStyle,
        worstHookStyle,
    };
}
