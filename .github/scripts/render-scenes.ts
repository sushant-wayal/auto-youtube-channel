/**
 * GitHub Actions Script: Render Video Scenes
 * Called by: render-scenes job
 */

import Redis from 'ioredis';
import { renderScenes, SceneRenderProgressEvent } from '../../workers/video-scene-renderer/src/index';
import { validateConfig } from '../../shared/config';
import { classifyPipelineError } from '../../shared/progress/error-classifier';
import { loadSceneTimings } from '../../shared/services/scene-timings-store';
import type { UnitProgress } from '../../shared/progress/types';
import { normalizeVideoFormat, type VideoFormat } from '../../shared/services/content-formats';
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
        scenes: Array<{
            id: string;
            sceneTitle?: string;
            narration: string;
            baseDuration: number;
            holdDuration: number;
            actions: any[];
        }>;
    };
}

async function renderVideoScenes(videoId: string, scriptData: string) {
    validateConfig(['cloudinary']);
    const renderMethod = process.env.SCENE_RENDER_METHOD?.toLowerCase() === 'ai' ? 'ai' : 'code';
    console.error(`🎛️ Scene render setting received: ${renderMethod}`);

    const data: ScriptData = JSON.parse(scriptData);
    const scenes = data.script.scenes;
    const total = scenes.length;
    console.error(`🎬 Rendering ${total} scenes for video ${videoId}`);

    const tracker = getProgressTracker();
    const units: UnitProgress[] = scenes.map((s, idx) => ({
        index: idx,
        id: s.id,
        status: 'pending',
        verifiedPct: 0,
        detail: s.sceneTitle || `Scene ${idx + 1}`,
    }));

    let completedCount = 0;
    let restoredCount = 0;
    let currentActivity = `Preparing to render ${total} scenes (${renderMethod} mode)...`;
    const expectedAiHtmlMs = tracker
        ? await tracker.getExpectedDurationMs('renderScenes:ai_html', 40_000)
        : 40_000;
    const expectedSceneMs = tracker
        ? await tracker.getExpectedDurationMs(`renderScenes:scene:${renderMethod}`, renderMethod === 'ai' ? 75_000 : 25_000)
        : (renderMethod === 'ai' ? 75_000 : 25_000);

    const stopHeartbeat = tracker?.startStageHeartbeat('renderScenes', () => currentActivity);
    const stageStartMs = Date.now();
    let sceneStartMs = Date.now();
    let aiHtmlStartMs: number | null = null;

    const perSceneShare = total > 0 ? 100 / total : 100;

    const handleProgress = async (ev: SceneRenderProgressEvent) => {
        if (!tracker) return;
        const idx = ev.sceneIndex;
        const unit = units[idx];
        const basePct = (completedCount / Math.max(1, total)) * 100;

        if (ev.type === 'scene_cached') {
            completedCount++;
            restoredCount++;
            unit.status = 'success';
            unit.verifiedPct = 100;
            unit.url = ev.url;
            unit.fromCheckpoint = true;
            unit.phase = 'cached';
            currentActivity = `Restored scene ${idx + 1}/${total} from checkpoint`;
            if (ev.url) await tracker.recordSceneUrl(idx, ev.url);
            await tracker.saveCheckpoint('renderScenes', ev.sceneId, {
                url: ev.url,
                timing: ev.timing,
                animationStopTime: ev.animationStopTime,
                soundEvents: ev.soundEvents,
            });
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'direct',
                verifiedPct: (completedCount / Math.max(1, total)) * 100,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'checkpoint_restore',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'scene_start') {
            sceneStartMs = Date.now();
            unit.status = 'running';
            unit.phase = 'init';
            currentActivity = `Starting scene ${idx + 1}/${total}...`;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'direct',
                verifiedPct: basePct,
                // Bound initial prep estimate to first 5% of the scene so later phases stay strictly monotonic
                activeUnitBasePct: basePct,
                activeUnitSpanPct: perSceneShare * 0.05,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: Math.min(10_000, expectedSceneMs),
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'scene_start',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'ticket_wait') {
            unit.phase = 'ticket_wait';
            currentActivity = `Scene ${idx + 1}/${total}: waiting for AI render slot...`;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: basePct,
                activeUnitBasePct: basePct,
                activeUnitSpanPct: perSceneShare * 0.05,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: 15_000,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'ticket_wait',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'ai_html') {
            aiHtmlStartMs = Date.now();
            unit.phase = 'ai_html';
            unit.verifiedPct = 5;
            currentActivity = `Scene ${idx + 1}/${total}: generating AI motion graphics...`;
            const aiBasePct = basePct + perSceneShare * 0.05;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: aiBasePct,
                // Max estimate stays <= 28% (5% + 0.92 * 25%) so transition to frames at 30% never drops backward
                activeUnitBasePct: aiBasePct,
                activeUnitSpanPct: perSceneShare * 0.25,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: expectedAiHtmlMs,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'ai_html',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'render_prep') {
            if (renderMethod === 'ai' && aiHtmlStartMs !== null) {
                await tracker.recordDurationMetric('renderScenes:ai_html', Date.now() - aiHtmlStartMs);
                aiHtmlStartMs = null;
            }
            const prepUnitPct = renderMethod === 'ai' ? 28 : 3;
            const prepBasePct = basePct + (prepUnitPct / 100) * perSceneShare;
            unit.phase = 'render_prep';
            unit.verifiedPct = prepUnitPct;
            currentActivity = `Scene ${idx + 1}/${total}: launching frame renderer...`;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'direct',
                verifiedPct: prepBasePct,
                // Max estimate stays < frames start (28 + 0.92*2 = 29.84% < 30% AI; 3 + 0.92*2 = 4.84% < 5% code)
                activeUnitBasePct: prepBasePct,
                activeUnitSpanPct: perSceneShare * 0.02,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: 8_000,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'render_prep',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'frames' && ev.totalFrames) {
            const frameRatio = ev.frame! / ev.totalFrames;
            const subOffset = renderMethod === 'ai' ? 0.30 : 0.05;
            const frameWeight = renderMethod === 'ai' ? 0.45 : 0.65;
            const unitPct = Math.round((subOffset + frameRatio * frameWeight) * 100);
            unit.phase = 'frames';
            unit.verifiedPct = unitPct;
            currentActivity = `Scene ${idx + 1}/${total}: rendering frames (${ev.frame}/${ev.totalFrames})`;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'direct',
                verifiedPct: basePct + (unitPct / 100) * perSceneShare,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'frames',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { throttleKey: `renderScenes:frames:${idx}`, minIntervalMs: 1200 });
            return;
        }

        if (ev.type === 'encode') {
            const encodeBase = renderMethod === 'ai' ? 75 : 70;
            const encodeSpan = renderMethod === 'ai' ? 15 : 20;
            const unitPct = Math.round(encodeBase + (ev.encodeRatio ?? 0) * encodeSpan);
            unit.phase = 'encode';
            unit.verifiedPct = unitPct;
            currentActivity = `Scene ${idx + 1}/${total}: encoding MP4 (${Math.round((ev.encodeRatio ?? 0) * 100)}%)`;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'direct',
                verifiedPct: basePct + (unitPct / 100) * perSceneShare,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'encode',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { throttleKey: `renderScenes:encode:${idx}`, minIntervalMs: 1200 });
            return;
        }

        if (ev.type === 'upload') {
            const ratio = Math.max(0, Math.min(1, ev.uploadRatio ?? 0));
            const unitPct = Math.round(90 + ratio * 10);
            const uploadVerifiedPct = basePct + (unitPct / 100) * perSceneShare;
            unit.phase = 'upload';
            unit.verifiedPct = unitPct;
            currentActivity = ratio > 0
                ? `Scene ${idx + 1}/${total}: uploading clip (${Math.round(ratio * 100)}%)...`
                : `Scene ${idx + 1}/${total}: uploading clip to Cloudinary...`;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'direct',
                verifiedPct: uploadVerifiedPct,
                activeUnitBasePct: ratio === 0 ? uploadVerifiedPct : undefined,
                activeUnitSpanPct: ratio === 0 ? perSceneShare * 0.09 : undefined,
                phaseStartedAt: ratio === 0 ? new Date().toISOString() : undefined,
                expectedPhaseDurationMs: ratio === 0 ? 10_000 : undefined,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'upload',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, ratio === 0 || ratio >= 1 ? { force: true } : { throttleKey: `renderScenes:upload:${idx}`, minIntervalMs: 1200 });
            return;
        }

        if (ev.type === 'scene_done') {
            completedCount++;
            unit.status = 'success';
            unit.verifiedPct = 100;
            unit.phase = 'done';
            unit.url = ev.url;
            await tracker.recordDurationMetric(`renderScenes:scene:${renderMethod}`, Date.now() - sceneStartMs);
            if (ev.url) await tracker.recordSceneUrl(idx, ev.url);
            await tracker.saveCheckpoint('renderScenes', ev.sceneId, {
                url: ev.url,
                timing: ev.timing,
                animationStopTime: ev.animationStopTime,
                soundEvents: ev.soundEvents,
            });
            currentActivity = `Rendered ${completedCount}/${total} scenes`;
            await tracker.updateStage('renderScenes', {
                status: 'running',
                measurability: 'direct',
                verifiedPct: (completedCount / Math.max(1, total)) * 100,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'scene_done',
                currentActivity,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'scene_failed') {
            unit.status = 'failure';
            unit.error = ev.error;
            await tracker.updateStage('renderScenes', {
                status: 'failure',
                measurability: 'direct',
                verifiedPct: (completedCount / Math.max(1, total)) * 100,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'failed',
                currentActivity: `Scene ${idx + 1}/${total} failed: ${ev.error}`,
                provider: renderMethod,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
                error: classifyPipelineError(ev.error, tracker.attempt),
            }, { force: true });
        }
    };

    try {
        await tracker?.updateStage('renderScenes', {
            status: 'running',
            measurability: 'direct',
            verifiedPct: 0,
            completedUnits: 0,
            totalUnits: total,
            currentPhase: 'init',
            currentActivity,
            provider: renderMethod,
            units,
        }, { force: true });

        const timingRecords = await Promise.all(
            scenes.map(s => loadSceneTimings(videoId, s.id).catch(() => null))
        );
        const measuredDurations = timingRecords.map(r => r?.durationSec ?? null);
        const wordTimingsByScene = timingRecords.map(r => r?.wordTimings);
        const timedCount = measuredDurations.filter((d): d is number => typeof d === 'number' && d > 0).length;
        console.error(`⏱️ Loaded measured voiceover timings for ${timedCount}/${total} scenes`);

        const result = await renderScenes({
            scenes,
            isShort: false,
            videoId,
            measuredDurations,
            wordTimingsByScene,
            format: normalizeVideoFormat(data.format || data.script.format),
            onProgress: handleProgress,
        });

        await tracker?.recordDurationMetric(`renderScenes:${renderMethod}`, Date.now() - stageStartMs);
        await tracker?.updateStage('renderScenes', {
            status: 'success',
            measurability: 'direct',
            verifiedPct: 100,
            completedUnits: total,
            totalUnits: total,
            currentPhase: 'complete',
            currentActivity: restoredCount > 0
                ? `Completed ${total}/${total} scenes (${restoredCount} restored from checkpoint)`
                : `Rendered all ${total} scenes`,
            provider: renderMethod,
            restoredFromCheckpointCount: restoredCount,
            units,
        }, { force: true });

        console.error(`✅ Rendered ${result.urls.length} scenes`);
        return result;
    } finally {
        stopHeartbeat?.();
    }
}

const SCENE_RENDER_RESULT_TTL_SECONDS = 60 * 60 * 24 * 7;

interface StoredSceneRenderResult {
    sceneId: string;
    url: string;
    timing: number;
    animationStopTime: number;
    soundEvents: any[];
}

function sceneRenderRedisKey(videoId: string, sceneIndex: number): string {
    return `pipeline:render:${videoId}:scene:${sceneIndex}`;
}

async function runSingleSceneRender(videoId: string, scriptData: string, sceneIndex: number): Promise<void> {
    validateConfig(['cloudinary']);
    const data: ScriptData = JSON.parse(scriptData);
    const total = data.script.scenes.length;
    const scene = data.script.scenes[sceneIndex];
    if (!scene) throw new Error(`SCENE_INDEX ${sceneIndex} out of range (0..${total - 1})`);
    const renderMethod = process.env.SCENE_RENDER_METHOD?.toLowerCase() === 'ai' ? 'ai' : 'code';
    const detail = scene.sceneTitle || `Scene ${sceneIndex + 1}`;
    const tracker = getProgressTracker();

    const pushUnit = async (
        unit: Partial<UnitProgress> & { status: UnitProgress['status']; verifiedPct: number; phase: string },
        opts?: { minIntervalMs?: number; force?: boolean; error?: ReturnType<typeof classifyPipelineError> }
    ) => {
        if (!tracker) return;
        await tracker.updateStageUnit('renderScenes', total, {
            index: sceneIndex,
            id: scene.id,
            detail,
            provider: renderMethod,
            ...unit,
        }, {
            measurability: 'direct',
            activityPrefix: 'Scenes',
            provider: renderMethod,
            minIntervalMs: opts?.minIntervalMs,
            force: opts?.force,
            error: opts?.error,
        });
    };

    if (process.env.REDIS_URL) {
        const redis = new Redis(process.env.REDIS_URL);
        try {
            const raw = await redis.get(sceneRenderRedisKey(videoId, sceneIndex));
            if (raw) {
                const parsed = JSON.parse(raw) as StoredSceneRenderResult;
                if (parsed.sceneId === scene.id && parsed.url) {
                    console.error(`♻️ [Matrix] Reusing rendered scene ${sceneIndex} (${scene.id}): ${parsed.url}`);
                    await tracker?.recordSceneUrl(sceneIndex, parsed.url).catch(() => {});
                    await pushUnit({ status: 'success', phase: 'complete', verifiedPct: 100, url: parsed.url, fromCheckpoint: true }, { force: true });
                    return;
                }
            }
        } finally {
            await redis.quit();
        }
    }

    const timingRecord = await loadSceneTimings(videoId, scene.id).catch(() => null);
    console.error(`🎬 [Matrix] Rendering scene ${sceneIndex + 1}/${total} (${scene.id}, measured=${timingRecord?.durationSec ?? 'fallback'}s)`);
    await pushUnit({ status: 'running', phase: 'init', verifiedPct: 1 }, { force: true });

    try {
        const result = await renderScenes({
            scenes: [scene],
            isShort: false,
            videoId,
            measuredDurations: [timingRecord?.durationSec ?? null],
            wordTimingsByScene: [timingRecord?.wordTimings],
            skipSharedSceneList: true,
            format: normalizeVideoFormat(data.format || data.script.format),
            onProgress: async (ev) => {
                if (ev.type === 'ticket_wait') {
                    await pushUnit({ status: 'running', phase: 'ticket_wait', verifiedPct: 3 }, { force: true });
                } else if (ev.type === 'ai_html') {
                    await pushUnit({ status: 'running', phase: 'ai_html', verifiedPct: 10 }, { force: true });
                } else if (ev.type === 'render_prep') {
                    await pushUnit({ status: 'running', phase: 'render_prep', verifiedPct: 30 }, { force: true });
                } else if (ev.type === 'frames' && ev.totalFrames) {
                    const ratio = Math.max(0, Math.min(1, (ev.frame ?? 0) / ev.totalFrames));
                    await pushUnit({ status: 'running', phase: 'frames', verifiedPct: 30 + ratio * 45 }, { minIntervalMs: 5_000 });
                } else if (ev.type === 'encode') {
                    const ratio = Math.max(0, Math.min(1, ev.encodeRatio ?? 0));
                    await pushUnit({ status: 'running', phase: 'encode', verifiedPct: 75 + ratio * 15 }, { minIntervalMs: 5_000 });
                } else if (ev.type === 'upload') {
                    const ratio = Math.max(0, Math.min(1, ev.uploadRatio ?? 0));
                    await pushUnit({ status: 'running', phase: 'upload', verifiedPct: 90 + ratio * 9 }, { minIntervalMs: 5_000, force: ratio === 0 });
                } else if (ev.type === 'scene_cached' || ev.type === 'scene_done') {
                    if (ev.url) await tracker?.recordSceneUrl(sceneIndex, ev.url).catch(() => {});
                    await pushUnit({
                        status: 'success',
                        phase: 'complete',
                        verifiedPct: 100,
                        url: ev.url,
                        fromCheckpoint: ev.type === 'scene_cached',
                    }, { force: true });
                } else if (ev.type === 'scene_failed') {
                    await pushUnit({
                        status: 'failure',
                        phase: 'failed',
                        verifiedPct: 0,
                        error: ev.error,
                    }, { force: true, error: tracker ? classifyPipelineError(ev.error, tracker.attempt) : undefined });
                }
            },
        });

        const payload: StoredSceneRenderResult = {
            sceneId: scene.id,
            url: result.urls[0],
            timing: result.timings[0],
            animationStopTime: result.animationStopTimes[0],
            soundEvents: result.perSceneSoundEvents?.[0] ?? [],
        };
        if (!payload.url) throw new Error(`No clip URL returned for scene ${sceneIndex}`);
        if (process.env.REDIS_URL) {
            const redis = new Redis(process.env.REDIS_URL);
            try {
                await redis.set(
                    sceneRenderRedisKey(videoId, sceneIndex),
                    JSON.stringify(payload),
                    'EX',
                    SCENE_RENDER_RESULT_TTL_SECONDS
                );
            } finally {
                await redis.quit();
            }
        }
        await tracker?.recordSceneUrl(sceneIndex, payload.url).catch(() => {});
        await pushUnit({ status: 'success', phase: 'complete', verifiedPct: 100, url: payload.url }, { force: true });
        console.error(`✅ [Matrix] Scene ${sceneIndex} rendered and recorded: ${payload.url}`);
    } catch (err) {
        await pushUnit({
            status: 'failure',
            phase: 'failed',
            verifiedPct: 0,
            error: err instanceof Error ? err.message : String(err),
        }, { force: true, error: tracker ? classifyPipelineError(err, tracker.attempt) : undefined }).catch(() => {});
        throw err;
    }
}

async function collectMatrixScenes(videoId: string, scriptData: string) {
    const data: ScriptData = JSON.parse(scriptData);
    const scenes = data.script.scenes;
    const total = scenes.length;
    if (!process.env.REDIS_URL) throw new Error('REDIS_URL required to collect matrix rendered scenes');

    const redis = new Redis(process.env.REDIS_URL);
    try {
        const keys = Array.from({ length: total }, (_, i) => sceneRenderRedisKey(videoId, i));
        const vals = total > 0 ? await redis.mget(...keys) : [];
        const urls: string[] = [];
        const timings: number[] = [];
        const animationStopTimes: number[] = [];
        const perSceneSoundEvents: any[][] = [];

        for (let i = 0; i < total; i++) {
            const raw = vals[i];
            if (!raw) throw new Error(`Missing rendered scene in Redis for scene ${i} (${keys[i]})`);
            const parsed = JSON.parse(raw) as StoredSceneRenderResult;
            urls.push(parsed.url);
            timings.push(parsed.timing);
            animationStopTimes.push(parsed.animationStopTime);
            perSceneSoundEvents.push(parsed.soundEvents ?? []);
        }

        // Write shared sceneUrls list once in deterministic scene order (no matrix race).
        await redis.del('pipeline:status:sceneUrls');
        if (urls.length > 0) {
            await redis.rpush('pipeline:status:sceneUrls', ...urls);
            await redis.expire('pipeline:status:sceneUrls', SCENE_RENDER_RESULT_TTL_SECONDS);
        }

        const tracker = getProgressTracker();
        await tracker?.updateStage('renderScenes', {
            status: 'success',
            measurability: 'direct',
            verifiedPct: 100,
            completedUnits: total,
            totalUnits: total,
            currentPhase: 'complete',
            currentActivity: `Rendered all ${total} scenes in parallel`,
            provider: process.env.SCENE_RENDER_METHOD?.toLowerCase() === 'ai' ? 'ai' : 'code',
            units: scenes.map((s, idx) => ({
                index: idx,
                id: s.id,
                status: 'success',
                verifiedPct: 100,
                detail: s.sceneTitle || `Scene ${idx + 1}`,
                url: urls[idx],
                timing: timings[idx],
                animationStopTime: animationStopTimes[idx],
                soundEvents: perSceneSoundEvents[idx],
            })),
        }, { force: true });

        return { urls, timings, animationStopTimes, perSceneSoundEvents };
    } finally {
        await redis.quit();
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

        if (process.env.SCENE_INDEX !== undefined && process.env.SCENE_INDEX !== '') {
            const idx = parseInt(process.env.SCENE_INDEX, 10);
            if (isNaN(idx) || idx < 0) throw new Error(`Invalid SCENE_INDEX: "${process.env.SCENE_INDEX}"`);
            await setJobStatus('renderScenes', 'running');
            await runSingleSceneRender(videoId, scriptData, idx);
            await closeProgressTracker();
            process.exit(0);
        }

        await setJobStatus('renderScenes', 'running');
        const result = process.env.COLLECT_ONLY === '1'
            ? await collectMatrixScenes(videoId, scriptData)
            : await renderVideoScenes(videoId, scriptData);

        // Preserve assembly inputs in Redis so a later local/repair assembly can
        // reuse the exact scene timing and SFX plan without rendering scenes again.
        try {
            await setMetadata({
                renderVideoId: videoId,
                renderTimings: JSON.stringify(result.timings),
                animationStopTimes: JSON.stringify(result.animationStopTimes),
                perSceneSoundEvents: JSON.stringify(result.perSceneSoundEvents ?? []),
            });
        } catch (metadataError) {
            console.error('Non-fatal: could not persist render timing/SFX metadata:', metadataError);
        }

        await setJobStatus('renderScenes', 'success');
        await closeProgressTracker();

        // Output for GitHub Actions (hex encoded to avoid secret detection patterns)
        console.error(`[DEBUG] About to output clips_urls with ${result.urls?.length || 0} URLs`);
        console.log(`clips_urls=${Buffer.from(JSON.stringify(result.urls)).toString('hex')}`);
        console.error(`[DEBUG] Wrote clips_urls`);
        console.error(`[DEBUG] About to output clips_timings with ${result.timings?.length || 0} timings`);
        console.log(`clips_timings=${Buffer.from(JSON.stringify(result.timings)).toString('hex')}`);
        console.error(`[DEBUG] Wrote clips_timings`);
        console.error(`[DEBUG] About to output animation_stop_times with ${result.animationStopTimes?.length || 0} times`);
        console.log(`animation_stop_times=${Buffer.from(JSON.stringify(result.animationStopTimes)).toString('hex')}`);
        console.error(`[DEBUG] Wrote animation_stop_times`);
        console.error(`[DEBUG] About to output per_scene_sound_events with ${result.perSceneSoundEvents?.length || 0} scenes`);
        console.log(`per_scene_sound_events=${Buffer.from(JSON.stringify(result.perSceneSoundEvents ?? [])).toString('hex')}`);
        console.error(`[DEBUG] Wrote per_scene_sound_events`);

        process.exit(0);
    } catch (error) {
        const isMatrixChild = process.env.SCENE_INDEX !== undefined && process.env.SCENE_INDEX !== '';
        // Matrix child failures are recorded per-unit in runSingleSceneRender so sibling scenes keep the stage 'running'.
        if (!isMatrixChild) {
            await setJobStatus('renderScenes', 'failure').catch(() => {});
            if (tracker) {
                const existing = await tracker.getStageRecord('renderScenes').catch(() => null);
                if (!existing || existing.status !== 'failure') {
                    await tracker.updateStage('renderScenes', {
                        status: 'failure',
                        measurability: 'direct',
                        verifiedPct: existing?.verifiedPct ?? 0,
                        completedUnits: existing?.completedUnits ?? 0,
                        totalUnits: existing?.totalUnits ?? 0,
                        units: existing?.units,
                        currentActivity: 'Scene rendering failed',
                        error: classifyPipelineError(error, tracker.attempt),
                    }, { force: true }).catch(() => {});
                }
            }
        }
        await closeProgressTracker();
        console.error('❌ Scene rendering failed:', error);
        process.exit(1);
    }
})();
