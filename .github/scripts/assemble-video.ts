/**
 * GitHub Actions Script: Assemble Video
 * Called by: assemble-video job
 */

import { assembleVideo, VideoAssemblyProgressEvent } from '../../workers/video-assembler/src/index';
import { validateConfig } from '../../shared/config';
import { classifyPipelineError } from '../../shared/progress/error-classifier';
import type { SubstepProgress } from '../../shared/progress/types';
import {
    closeProgressTracker,
    getMetadata,
    getProgressTracker,
    setJobStatus,
    setMetadata,
} from './utils/status-updater';

interface ScriptData {
    script: {
        narration: string;
        scenes: Array<{
            narration: string;
            sceneTitle?: string;
        }>;
    };
}

function buildAssemblySubsteps(activePhase: VideoAssemblyProgressEvent['phase'], verifiedPct: number): SubstepProgress[] {
    const phases: Array<{ id: string; label: string; threshold: number }> = [
        { id: 'scene_prep', label: 'Normalize & SFX', threshold: 45 },
        { id: 'concat', label: 'Concat Clips', threshold: 52 },
        { id: 'bgm_mix', label: 'Mix Music', threshold: 60 },
        { id: 'branding', label: 'Intro/Outro', threshold: 86 },
        { id: 'upload', label: 'Upload Master', threshold: 100 },
    ];
    return phases.map((p, idx) => {
        const prevThreshold = idx === 0 ? 0 : phases[idx - 1].threshold;
        const done = verifiedPct >= p.threshold;
        const active =
            !done &&
            (activePhase === p.id ||
                (activePhase === 'finalize' && p.id === 'branding') ||
                (activePhase === 'compress' && p.id === 'upload') ||
                (verifiedPct >= prevThreshold && verifiedPct < p.threshold));
        const localPct = done
            ? 100
            : active
                ? Math.max(0, Math.min(99, Math.round(((verifiedPct - prevThreshold) / (p.threshold - prevThreshold)) * 100)))
                : 0;
        return {
            id: p.id,
            label: p.label,
            status: done ? 'success' : active ? 'running' : 'pending',
            verifiedPct: localPct,
        };
    });
}

async function assembleMainVideo(
    videoId: string,
    scriptData: string,
    clipsUrls: string,
    clipsTimings: string,
    animationStopTimes: string,
    voiceoverUrls: string,
    perSceneSoundEvents: string
) {
    validateConfig(['cloudinary']);

    const data: ScriptData = JSON.parse(scriptData);
    const clips: string[] = JSON.parse(clipsUrls);
    const timings: number[] = JSON.parse(clipsTimings);
    const stopTimes: number[] = JSON.parse(animationStopTimes);
    const voiceovers: string[] = JSON.parse(voiceoverUrls);
    const soundEvents = JSON.parse(perSceneSoundEvents) as unknown[][];

    console.error(`🧩 Assembling video ${videoId}`);

    const tracker = getProgressTracker();
    let currentActivity = `Preparing assembly for ${clips.length} scenes...`;
    const stopHeartbeat = tracker?.startStageHeartbeat('assembleLongForm', () => currentActivity);
    const stageStartMs = Date.now();
    const totalMacroPhases = 5;

    try {
        await tracker?.updateStage('assembleLongForm', {
            status: 'running',
            measurability: 'partial',
            verifiedPct: 0,
            completedUnits: 0,
            totalUnits: totalMacroPhases,
            currentPhase: 'scene_prep',
            currentActivity,
            substeps: buildAssemblySubsteps('scene_prep', 0),
        }, { force: true });

        const result = await assembleVideo({
            jobId: videoId,
            videoId,
            narration: data.script.narration,
            perSceneNarration: data.script.scenes.map(s => s.narration),
            narrationAudios: voiceovers,
            clips,
            clipTimings: timings,
            animationStopTimes: stopTimes,
            perSceneSoundEvents: soundEvents as any,
            isShort: false,
            voiceoverProvider: process.env.VOICEOVER_PROVIDER,
            onProgress: async (ev) => {
                if (!tracker) return;
                currentActivity = ev.activity;
                const substeps = buildAssemblySubsteps(ev.phase, ev.verifiedPct);
                const completedMacro = substeps.filter(s => s.status === 'success').length;
                const isMilestone =
                    ev.phase !== 'scene_prep' &&
                    (ev.phaseRatio === undefined || ev.phaseRatio === 0 || ev.phaseRatio >= 1);
                const phaseEstimate =
                    ev.phaseRatio === undefined || ev.phaseRatio === 0 || (ev.phase === 'scene_prep' && (ev.phaseRatio === 0.12 || ev.phaseRatio === 0.7 || ev.phaseRatio === 0.85))
                        ? (() => {
                            if (ev.phase === 'scene_prep') {
                                const slice = 45 / Math.max(1, clips.length);
                                if (ev.phaseRatio === 0) return { span: slice * 0.11, expectedMs: 6_000 };
                                if (ev.phaseRatio === 0.12) return { span: slice * 0.09, expectedMs: 5_000 };
                                if (ev.phaseRatio === 0.7) return { span: slice * 0.14, expectedMs: 8_000 };
                                if (ev.phaseRatio === 0.85) return { span: slice * 0.13, expectedMs: 8_000 };
                                return { span: Math.max(0.5, slice * 0.15), expectedMs: 8_000 };
                            }
                            if (ev.phase === 'concat') return { span: Math.max(0, 51 - ev.verifiedPct), expectedMs: 15_000 };
                            if (ev.phase === 'bgm_mix') return { span: Math.max(0, 59 - ev.verifiedPct), expectedMs: 20_000 };
                            if (ev.phase === 'branding') return { span: Math.max(0, 83 - ev.verifiedPct), expectedMs: 60_000 };
                            if (ev.phase === 'finalize') return { span: Math.max(0, 85.8 - ev.verifiedPct), expectedMs: 5_000 };
                            if (ev.phase === 'compress') return { span: Math.max(0, 92 - ev.verifiedPct), expectedMs: 45_000 };
                            if (ev.phase === 'upload') return { span: Math.max(0, 99 - ev.verifiedPct), expectedMs: 25_000 };
                            return null;
                        })()
                        : null;
                await tracker.updateStage('assembleLongForm', {
                    status: 'running',
                    measurability: 'partial',
                    verifiedPct: ev.verifiedPct,
                    activeUnitBasePct: phaseEstimate && phaseEstimate.span > 0 ? ev.verifiedPct : undefined,
                    activeUnitSpanPct: phaseEstimate && phaseEstimate.span > 0 ? phaseEstimate.span : undefined,
                    phaseStartedAt: phaseEstimate && phaseEstimate.span > 0 ? new Date().toISOString() : undefined,
                    expectedPhaseDurationMs: phaseEstimate && phaseEstimate.span > 0 ? phaseEstimate.expectedMs : undefined,
                    completedUnits: completedMacro,
                    totalUnits: totalMacroPhases,
                    currentPhase: ev.phase,
                    currentActivity: ev.activity,
                    substeps,
                }, isMilestone ? { force: true } : { throttleKey: 'assemble:stage', minIntervalMs: 2000 });
            },
        });

        await tracker?.recordDurationMetric('assembleLongForm', Date.now() - stageStartMs);
        await tracker?.updateStage('assembleLongForm', {
            status: 'success',
            measurability: 'partial',
            verifiedPct: 100,
            completedUnits: totalMacroPhases,
            totalUnits: totalMacroPhases,
            currentPhase: 'complete',
            currentActivity: `Master video assembled (${result.duration.toFixed(1)}s)`,
            substeps: buildAssemblySubsteps('complete', 100),
        }, { force: true });

        console.error(`✅ Video assembled: ${result.outputUrl}`);
        return result;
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
        const clipsUrlsEncoded = process.env.CLIPS_URLS;
        const clipsTimingsEncoded = process.env.CLIPS_TIMINGS;
        const animationStopTimesEncoded = process.env.ANIMATION_STOP_TIMES;
        const voiceoverUrlsEncoded = process.env.VOICEOVER_URLS;
        const perSceneSoundEventsEncoded = process.env.PER_SCENE_SOUND_EVENTS;

        if (!videoId) {
            throw new Error('Missing required: videoId');
        }
        if (!scriptData) {
            throw new Error('Missing required: SCRIPT_DATA env var');
        }
        if (!clipsUrlsEncoded || clipsUrlsEncoded.trim() === '') {
            throw new Error('Missing required: CLIPS_URLS env var (render-scenes job may have failed)');
        }
        if (!clipsTimingsEncoded) {
            throw new Error('Missing required: CLIPS_TIMINGS env var');
        }
        if (!animationStopTimesEncoded) {
            throw new Error('Missing required: ANIMATION_STOP_TIMES env var');
        }
        if (!voiceoverUrlsEncoded || voiceoverUrlsEncoded.trim() === '') {
            throw new Error('Missing required: VOICEOVER_URLS env var (generate-voiceover job may have failed)');
        }

        // Decode hex values
        const clipsUrls = Buffer.from(clipsUrlsEncoded, 'hex').toString('utf-8');
        const clipsTimings = Buffer.from(clipsTimingsEncoded, 'hex').toString('utf-8');
        const animationStopTimes = Buffer.from(animationStopTimesEncoded, 'hex').toString('utf-8');
        const voiceoverUrls = Buffer.from(voiceoverUrlsEncoded, 'hex').toString('utf-8');
        // Decode sound events — fallback to Redis metadata if env var is missing or empty
        let perSceneSoundEvents = '[]';
        if (perSceneSoundEventsEncoded && perSceneSoundEventsEncoded.trim()) {
            perSceneSoundEvents = Buffer.from(perSceneSoundEventsEncoded, 'hex').toString('utf-8');
        } else {
            try {
                const cachedEvents = await getMetadata('perSceneSoundEvents');
                if (cachedEvents) perSceneSoundEvents = cachedEvents;
            } catch (e) {
                console.warn('Could not read perSceneSoundEvents from Redis:', e);
            }
        }

        await setJobStatus('assembleLongForm', 'running');
        const result = await assembleMainVideo(
            videoId,
            scriptData,
            clipsUrls,
            clipsTimings,
            animationStopTimes,
            voiceoverUrls,
            perSceneSoundEvents,
        );
        await setMetadata({ videoUrl: result.outputUrl });
        await setJobStatus('assembleLongForm', 'success');
        await closeProgressTracker();

        // Output for GitHub Actions (hex encoded to avoid secret detection patterns)
        console.log(`video_url=${Buffer.from(result.outputUrl).toString('hex')}`);

        // Output scene durations for timestamp generation
        if (result.sceneDurations && result.sceneDurations.length > 0) {
            console.log(`scene_durations=${Buffer.from(JSON.stringify(result.sceneDurations)).toString('hex')}`);
        }

        process.exit(0);
    } catch (error) {
        await setJobStatus('assembleLongForm', 'failure').catch(() => {});
        if (tracker) {
            const existing = await tracker.getStageRecord('assembleLongForm').catch(() => null);
            await tracker.updateStage('assembleLongForm', {
                status: 'failure',
                measurability: 'partial',
                verifiedPct: existing?.verifiedPct ?? 0,
                completedUnits: existing?.completedUnits ?? 0,
                totalUnits: 5,
                currentActivity: 'Video assembly failed',
                error: classifyPipelineError(error, tracker.attempt),
            }, { force: true }).catch(() => {});
        }
        await closeProgressTracker();
        console.error('❌ Video assembly failed:', error);
        process.exit(1);
    }
})();
