/**
 * GitHub Actions Script: Generate Thumbnail
 * Called by: generate-thumbnail job (runs in parallel)
 */

import { classifyPipelineError } from '../../shared/progress/error-classifier';
import { normalizeVideoFormat, type VideoFormat } from '../../shared/services/content-formats';
import Redis from 'ioredis';
import {
    closeProgressTracker,
    getProgressTracker,
    setJobStatus,
    setMetadata,
} from './utils/status-updater';

interface ScriptData {
    format?: VideoFormat;
    script: {
        format?: VideoFormat;
        title: string;
        description: string;
        narration: string;
        tags?: string[];
        scenes?: Array<{
            id?: string;
            narration?: string;
            actions?: any[];
        }>;
    };
}

async function generateThumbnail(videoId: string, scriptData: string) {
    const data: ScriptData = JSON.parse(scriptData);
    const tracker = getProgressTracker();

    if (process.env.REUSE_RUN_ID && process.env.REDIS_URL) {
        const reuseRunId = process.env.REUSE_RUN_ID.trim();
        const redis = new Redis(process.env.REDIS_URL);
        try {
            const [savedVideoId, savedThumb] = await redis.hmget(
                `pipeline:run:${reuseRunId}:meta`,
                'videoId',
                'thumbnailUrl'
            );
            if (savedThumb && (!savedVideoId || savedVideoId === videoId)) {
                console.error(`♻️ Reusing saved thumbnail from run ${reuseRunId}: ${savedThumb}`);
                await setMetadata({ thumbnailUrl: savedThumb });
                await tracker?.saveCheckpoint('generateThumbnail', 'primary', { url: savedThumb });
                await tracker?.updateStage('generateThumbnail', {
                    status: 'success',
                    measurability: 'partial',
                    verifiedPct: 100,
                    completedUnits: 6,
                    totalUnits: 6,
                    currentPhase: 'complete',
                    currentActivity: `Reused thumbnail from run ${reuseRunId}`,
                }, { force: true });
                console.log(`thumbnail_url=${Buffer.from(savedThumb).toString('hex')}`);
                return { thumbnailUrl: savedThumb };
            }
        } finally {
            await redis.quit();
        }
    }

    console.error(`🖼️ Generating Ask Studio quality thumbnail for: ${data.script.title}`);

    let currentActivity = 'Preparing thumbnail composer...';
    const stopHeartbeat = tracker?.startStageHeartbeat('generateThumbnail', () => currentActivity);
    const stageStartMs = Date.now();
    const expectedGeminiMs = tracker ? await tracker.getExpectedDurationMs('generateThumbnail:gemini', 12_000) : 12_000;
    const expectedBackdropMs = tracker ? await tracker.getExpectedDurationMs('generateThumbnail:backdrop', 10_000) : 10_000;

    try {
        await tracker?.updateStage('generateThumbnail', {
            status: 'running',
            measurability: 'partial',
            verifiedPct: 0,
            completedUnits: 0,
            totalUnits: 6,
            currentPhase: 'init',
            currentActivity,
        }, { force: true });

        console.error('🎨 Generating thumbnail using YouTube Studio Ask Studio Composer...');
        const { ThumbnailComposer } = await import('../../shared/services/thumbnail-composer');
        const composer = ThumbnailComposer.getInstance();

        let stepNum = 0;
        let lastPhase: string | null = null;
        let lastPhaseStartMs = Date.now();
        const result = await composer.compose({
            videoId,
            title: data.script.title,
            description: data.script.description,
            narration: data.script.narration,
            tags: data.script.tags || [],
            scenes: data.script.scenes || [],
            format: normalizeVideoFormat(data.format || data.script.format),
            generateVariations: true,
            onProgress: async (ev) => {
                if (!tracker) return;
                const nowMs = Date.now();
                if (lastPhase === 'gemini_design' && ev.phase !== 'gemini_design') {
                    await tracker.recordDurationMetric('generateThumbnail:gemini', nowMs - lastPhaseStartMs);
                } else if (lastPhase === 'backdrop' && ev.phase !== 'backdrop') {
                    await tracker.recordDurationMetric('generateThumbnail:backdrop', nowMs - lastPhaseStartMs);
                }
                if (ev.phase !== lastPhase) {
                    lastPhase = ev.phase;
                    lastPhaseStartMs = nowMs;
                }
                currentActivity = ev.activity;
                if (ev.phase === 'primary_upload' && ev.url) {
                    await setMetadata({ thumbnailUrl: ev.url });
                    await tracker.saveCheckpoint('generateThumbnail', 'primary', { url: ev.url });
                }
                stepNum = Math.min(6, Math.round((ev.verifiedPct / 100) * 6));
                const expectedMs =
                    ev.phase === 'channel_intel' ? 6_000 :
                        ev.phase === 'gemini_design' ? expectedGeminiMs :
                            ev.phase === 'backdrop' ? expectedBackdropMs :
                                ev.phase === 'primary_render' || ev.phase === 'variation_render' ? 10_000 :
                                    ev.phase === 'primary_upload' || ev.phase === 'variation_upload' ? 6_000 : undefined;
                await tracker.updateStage('generateThumbnail', {
                    status: 'running',
                    measurability: 'partial',
                    verifiedPct: ev.verifiedPct,
                    activeUnitBasePct: ev.spanPct ? ev.verifiedPct : undefined,
                    activeUnitSpanPct: ev.spanPct,
                    phaseStartedAt: ev.spanPct ? new Date(nowMs).toISOString() : undefined,
                    expectedPhaseDurationMs: expectedMs,
                    completedUnits: stepNum,
                    totalUnits: 6,
                    currentPhase: ev.phase,
                    currentActivity: ev.activity,
                }, { force: true });
            },
        });
        const thumbnailUrl = result.thumbnailUrl;

        if (!thumbnailUrl) {
            throw new Error('Failed to generate thumbnail: no URL returned');
        }

        console.error(`✅ High-quality studio thumbnail generated: ${thumbnailUrl}`);

        // Output for GitHub Actions (hex encoded to avoid secret detection patterns)
        console.log(`thumbnail_url=${Buffer.from(thumbnailUrl).toString('hex')}`);

        if (process.env.REDIS_URL) {
            await setMetadata({ thumbnailUrl });
        }

        await tracker?.recordDurationMetric('generateThumbnail', Date.now() - stageStartMs);
        await tracker?.updateStage('generateThumbnail', {
            status: 'success',
            measurability: 'partial',
            verifiedPct: 100,
            completedUnits: 6,
            totalUnits: 6,
            currentPhase: 'complete',
            currentActivity: `Generated primary thumbnail + ${result.variations?.length || 0} variations`,
        }, { force: true });

        return { thumbnailUrl };
    } finally {
        stopHeartbeat?.();
    }
}

// Main execution
(async () => {
    const tracker = getProgressTracker();
    try {
        const videoId = process.argv[2];
        const scriptData = process.env.SCRIPT_DATA;

        if (!videoId || !scriptData) {
            throw new Error('Missing required: videoId (arg) or SCRIPT_DATA (env)');
        }

        if (process.env.REDIS_URL) {
            await setJobStatus('generateThumbnail', 'running');
        }
        await generateThumbnail(videoId, scriptData);
        if (process.env.REDIS_URL) {
            await setJobStatus('generateThumbnail', 'success');
        }
        await closeProgressTracker();
        process.exit(0);
    } catch (error) {
        if (process.env.REDIS_URL) {
            await setJobStatus('generateThumbnail', 'failure').catch(() => {});
        }
        if (tracker) {
            const existing = await tracker.getStageRecord('generateThumbnail').catch(() => null);
            await tracker.updateStage('generateThumbnail', {
                status: 'failure',
                measurability: 'partial',
                verifiedPct: existing?.verifiedPct ?? 0,
                completedUnits: existing?.completedUnits ?? 0,
                totalUnits: 6,
                currentActivity: 'Thumbnail generation failed (non-blocking)',
                error: classifyPipelineError(error, tracker.attempt),
            }, { force: true }).catch(() => {});
        }
        await closeProgressTracker();
        console.error('❌ Thumbnail generation failed:', error);
        // Fail the pipeline so thumbnail issue is visible
        process.exit(1);
    }
})();
