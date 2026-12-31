/**
 * GitHub Actions Script: Generate Voice-Overs
 * Called by: generate-voiceover job
 */

import {
    generateVoiceOvers,
    VoiceoverCheckpointMap,
    VoiceoverProgressEvent,
} from '../../workers/voice-over-generation/src/index';
import { validateConfig } from '../../shared/config';
import { classifyPipelineError } from '../../shared/progress/error-classifier';
import type { UnitProgress } from '../../shared/progress/types';
import { getFormatDefinition, type VideoFormat } from '../../shared/services/content-formats';
import {
    clearList,
    closeProgressTracker,
    getProgressTracker,
    setJobStatus,
} from './utils/status-updater';
import Redis from 'ioredis';

interface ScriptData {
    format?: VideoFormat;
    script: {
        format?: VideoFormat;
        scenes: Array<{
            id?: string;
            narration: string;
        }>;
    };
}

function resolveFormatSpeed(data: ScriptData): number | undefined {
    if (process.env.F5_FORMAT_SPEED_LOCK === '1') return undefined;
    return getFormatDefinition(data.format || data.script.format).speedLong;
}

async function syncLegacyVoiceoverList(urlsByIndex: Map<number, string>): Promise<void> {
    if (!process.env.REDIS_URL) return;
    const ordered = Array.from(urlsByIndex.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, u]) => u);
    const redis = new Redis(process.env.REDIS_URL);
    try {
        await redis.del('pipeline:status:voiceoverUrls');
        if (ordered.length > 0) {
            await redis.rpush('pipeline:status:voiceoverUrls', ...ordered);
            await redis.expire('pipeline:status:voiceoverUrls', 60 * 60 * 24 * 7);
        }
    } finally {
        await redis.quit();
    }
}

async function generateNarration(videoId: string, scriptData: string) {
    validateConfig(['cloudinary', 'voiceover']);
    const initialProvider = 'f5';
    console.error(`🎛️ Voiceover provider locked to: ${initialProvider}`);

    const data: ScriptData = JSON.parse(scriptData);
    const narrations = data.script.scenes.map(s => s.narration);
    const sceneIds = data.script.scenes.map((s, idx) => s.id || `scene-${idx + 1}`);
    const total = narrations.length;
    console.error(`🎤 Generating ${total} voice-overs for video ${videoId}`);

    const tracker = getProgressTracker();
    const units: UnitProgress[] = narrations.map((n, idx) => ({
        index: idx,
        id: `scene-${idx + 1}`,
        status: 'pending',
        verifiedPct: 0,
        detail: n ? `${n.split(/\s+/).filter(Boolean).length} words` : 'Silent hook',
    }));

    // Load durable checkpoints from Redis (Decision 3)
    const checkpoints: VoiceoverCheckpointMap = {};
    if (tracker) {
        const stored = await tracker.getAllCheckpoints('generateVoiceover');
        for (const [k, cp] of Object.entries(stored)) {
            const idx = parseInt(k.replace('vo-', ''), 10);
            if (!isNaN(idx) && cp.url && cp.textHash) {
                checkpoints[idx] = { url: cp.url, provider: cp.provider || initialProvider, textHash: cp.textHash };
            }
        }
    }

    const expectedPerSceneMs = tracker
        ? await tracker.getExpectedDurationMs(`generateVoiceover:scene:${initialProvider}`, initialProvider === 'f5' ? 30_000 : 10_000)
        : (initialProvider === 'f5' ? 30_000 : 10_000);
    const expectedF5ModelMs = tracker
        ? await tracker.getExpectedDurationMs('generateVoiceover:f5_model', 25_000)
        : 25_000;

    let completedCount = 0;
    let restoredCount = 0;
    let fallbackUsed = false;
    let activeProvider: 'gemini' | 'f5' = initialProvider;
    let currentActivity = `Initializing ${initialProvider.toUpperCase()} TTS for ${total} tracks...`;
    const urlsByIndex = new Map<number, string>();
    const perSceneShare = total > 0 ? 100 / total : 100;
    const stageStartMs = Date.now();
    let f5ModelStartMs: number | null = null;
    const sceneStartTimes = new Map<number, number>();
    const stopHeartbeat = tracker?.startStageHeartbeat('generateVoiceover', () => currentActivity);

    const getProgressedUnits = () =>
        Math.max(
            completedCount,
            units.filter(u => u.status === 'success' || u.phase === 'inferred' || u.phase === 'upload').length
        );

    const handleProgress = async (ev: VoiceoverProgressEvent) => {
        if (!tracker) return;
        activeProvider = ev.provider;
        const unit = units[ev.index];
        const basePct = (completedCount / Math.max(1, total)) * 100;

        if (ev.type === 'scene_cached') {
            completedCount++;
            restoredCount++;
            if (ev.url) {
                urlsByIndex.set(ev.index, ev.url);
                await tracker.recordVoiceoverUrl(ev.index, ev.url);
                await syncLegacyVoiceoverList(urlsByIndex).catch(() => {});
            }
            if (unit) {
                unit.status = 'success';
                unit.verifiedPct = 100;
                unit.url = ev.url;
                unit.provider = ev.provider;
                unit.fromCheckpoint = true;
            }
            currentActivity = `Restored ${completedCount}/${total} tracks from checkpoint (${restoredCount} reused)`;
            await tracker.updateStage('generateVoiceover', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: (completedCount / Math.max(1, total)) * 100,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'checkpoint_restore',
                currentActivity,
                provider: activeProvider,
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'model_loading') {
            f5ModelStartMs = Date.now();
            currentActivity = 'Loading F5 neural TTS model...';
            await tracker.updateStage('generateVoiceover', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: basePct,
                activeUnitBasePct: basePct,
                activeUnitSpanPct: Math.min(8, 100 - basePct),
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: expectedF5ModelMs,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'f5_model_load',
                currentActivity,
                provider: 'f5',
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'model_loaded') {
            if (f5ModelStartMs !== null) {
                await tracker.recordDurationMetric('generateVoiceover:f5_model', Date.now() - f5ModelStartMs);
                f5ModelStartMs = null;
            }
            const readyPct = Math.max(basePct, 8);
            currentActivity = 'F5 model loaded — starting batch inference...';
            await tracker.updateStage('generateVoiceover', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: readyPct,
                activeUnitBasePct: readyPct,
                activeUnitSpanPct: Math.min(perSceneShare * 0.5, 100 - readyPct),
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: expectedPerSceneMs,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'f5_model_ready',
                currentActivity,
                provider: 'f5',
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'scene_start') {
            sceneStartTimes.set(ev.index, Date.now());
            if (unit) {
                unit.status = 'running';
                unit.phase = 'synthesize';
                unit.provider = ev.provider;
            }
            currentActivity = `Synthesizing track ${ev.index + 1}/${total} (${ev.provider.toUpperCase()})...`;
            await tracker.updateStage('generateVoiceover', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: basePct,
                activeUnitBasePct: basePct,
                activeUnitSpanPct: perSceneShare * 0.75,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: expectedPerSceneMs,
                completedUnits: getProgressedUnits(),
                totalUnits: total,
                currentPhase: 'synthesize',
                currentActivity,
                provider: ev.provider,
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'scene_retrying') {
            if (unit) {
                unit.status = 'retrying';
                unit.phase = 'retrying';
            }
            currentActivity = `Gemini TTS rate-limited on track ${ev.index + 1}/${total} — retrying (${ev.attempt}/${ev.maxAttempts})...`;
            await tracker.updateStage('generateVoiceover', {
                status: 'retrying',
                measurability: 'partial',
                verifiedPct: basePct,
                activeUnitBasePct: basePct,
                activeUnitSpanPct: perSceneShare * 0.5,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: 12_000,
                completedUnits: getProgressedUnits(),
                totalUnits: total,
                currentPhase: 'retrying',
                currentActivity,
                provider: ev.provider,
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'scene_inferred') {
            const started = sceneStartTimes.get(ev.index);
            if (started) {
                await tracker.recordDurationMetric(`generateVoiceover:scene:${ev.provider}`, Date.now() - started);
                sceneStartTimes.delete(ev.index);
            }
            // F5 batch inference finished for this scene; local WAV ready for upload
            if (unit) {
                unit.status = 'running';
                unit.phase = 'inferred';
                unit.verifiedPct = 70;
            }
            const inferredCount = units.filter(u => u.status === 'success' || u.phase === 'inferred').length;
            const inferredPct = Math.min(95, (inferredCount / Math.max(1, total)) * 70);
            currentActivity = `F5 synthesized ${inferredCount}/${total} tracks — awaiting upload...`;
            await tracker.updateStage('generateVoiceover', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: inferredPct,
                activeUnitBasePct: inferredPct,
                activeUnitSpanPct: Math.max(0, Math.min(perSceneShare * 0.4, 95 - inferredPct)),
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: expectedPerSceneMs,
                completedUnits: inferredCount,
                totalUnits: total,
                currentPhase: 'f5_inference',
                currentActivity,
                provider: 'f5',
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'scene_upload') {
            if (unit) {
                unit.status = 'running';
                unit.phase = 'upload';
                unit.verifiedPct = 80;
            }
            const uploadBasePct = Math.max(basePct, (completedCount / Math.max(1, total)) * 100);
            currentActivity = `Uploading track ${ev.index + 1}/${total} to Cloudinary...`;
            await tracker.updateStage('generateVoiceover', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: uploadBasePct,
                activeUnitBasePct: uploadBasePct,
                activeUnitSpanPct: Math.max(0, Math.min(perSceneShare * 0.2, 99 - uploadBasePct)),
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: 8_000,
                completedUnits: getProgressedUnits(),
                totalUnits: total,
                currentPhase: 'upload',
                currentActivity,
                provider: ev.provider,
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'scene_done') {
            const started = sceneStartTimes.get(ev.index);
            if (started) {
                await tracker.recordDurationMetric(`generateVoiceover:scene:${ev.provider}`, Date.now() - started);
                sceneStartTimes.delete(ev.index);
            }
            completedCount++;
            if (ev.url) {
                urlsByIndex.set(ev.index, ev.url);
                await tracker.recordVoiceoverUrl(ev.index, ev.url);
                await syncLegacyVoiceoverList(urlsByIndex).catch(() => {});
                if (ev.textHash) {
                    await tracker.saveCheckpoint('generateVoiceover', `vo-${ev.index}`, {
                        url: ev.url,
                        provider: ev.provider,
                        textHash: ev.textHash,
                    });
                }
            }
            if (unit) {
                unit.status = 'success';
                unit.verifiedPct = 100;
                unit.phase = 'done';
                unit.url = ev.url;
                unit.provider = ev.provider;
            }
            currentActivity = `Generated ${completedCount}/${total} voiceover tracks (${ev.provider.toUpperCase()})`;
            await tracker.updateStage('generateVoiceover', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: (completedCount / Math.max(1, total)) * 100,
                completedUnits: completedCount,
                totalUnits: total,
                currentPhase: 'scene_done',
                currentActivity,
                provider: ev.provider,
                fallbackUsed,
                restoredFromCheckpointCount: restoredCount,
                units: [...units],
            }, { force: true });
            return;
        }

        if (ev.type === 'provider_fallback') {
            fallbackUsed = true;
            activeProvider = ev.fallbackTo || (ev.provider === 'f5' ? 'gemini' : 'f5');
            // Reset completedCount before fallback replays cached hits cleanly
            completedCount = 0;
            restoredCount = 0;
            currentActivity = `Primary provider (${ev.provider.toUpperCase()}) failed — switching to ${activeProvider.toUpperCase()} fallback`;
            await tracker.updateStage('generateVoiceover', {
                status: 'retrying',
                measurability: 'partial',
                verifiedPct: Math.min(95, (urlsByIndex.size / Math.max(1, total)) * 100),
                completedUnits: urlsByIndex.size,
                totalUnits: total,
                currentPhase: 'fallback',
                currentActivity,
                provider: activeProvider,
                fallbackUsed: true,
                units: [...units],
            }, { force: true });
        }
    };

    try {
        await tracker?.updateStage('generateVoiceover', {
            status: 'running',
            measurability: 'partial',
            verifiedPct: 0,
            completedUnits: 0,
            totalUnits: total,
            currentPhase: 'init',
            currentActivity,
            provider: initialProvider,
            units,
        }, { force: true });

        const result = await generateVoiceOvers({
            perSceneNarration: narrations,
            sceneIds,
            videoId,
            voice: 'Puck',
            speed: resolveFormatSpeed(data),
            checkpoints,
            onProgress: handleProgress,
        });

        await tracker?.recordDurationMetric(`generateVoiceover:${result.providerUsed}`, Date.now() - stageStartMs);
        await tracker?.updateStage('generateVoiceover', {
            status: 'success',
            measurability: 'partial',
            verifiedPct: 100,
            completedUnits: total,
            totalUnits: total,
            currentPhase: 'complete',
            currentActivity: result.fallbackUsed
                ? `Completed ${total} tracks via ${result.providerUsed.toUpperCase()} fallback`
                : `Completed ${total} voiceover tracks (${result.providerUsed.toUpperCase()})`,
            provider: result.providerUsed,
            fallbackUsed: result.fallbackUsed,
            restoredFromCheckpointCount: restoredCount,
            units,
        }, { force: true });

        console.error(`✅ Generated ${result.urls.length} voice-overs`);
        return result;
    } finally {
        stopHeartbeat?.();
    }
}

async function runSingleSceneVoiceover(videoId: string, scriptData: string, sceneIndex: number): Promise<void> {
    validateConfig(['cloudinary', 'voiceover']);
    const data: ScriptData = JSON.parse(scriptData);
    const total = data.script.scenes.length;
    const scene = data.script.scenes[sceneIndex];
    if (!scene) throw new Error(`SCENE_INDEX ${sceneIndex} out of range (0..${total - 1})`);
    const sceneId = scene.id || `scene-${sceneIndex + 1}`;
    const tracker = getProgressTracker();
    console.error(`🎤 [Matrix] Generating voiceover scene ${sceneIndex + 1}/${total} (${sceneId}, nfe_step=${process.env.F5_NFE_STEP || 32})`);

    await tracker?.updateStageUnit('generateVoiceover', total, {
        index: sceneIndex,
        id: sceneId,
        status: 'running',
        phase: 'synthesizing',
        verifiedPct: 5,
        detail: `Scene ${sceneIndex + 1}`,
        provider: 'f5',
    }, { measurability: 'partial', activityPrefix: 'Voiceover', provider: 'f5', force: true });

    try {
        const result = await generateVoiceOvers({
            perSceneNarration: [scene.narration],
            sceneIds: [sceneId],
            videoId,
            voice: 'Puck',
            speed: resolveFormatSpeed(data),
            onProgress: async (ev) => {
                if (!tracker) return;
                if (ev.type === 'scene_start') {
                    await tracker.updateStageUnit('generateVoiceover', total, {
                        index: sceneIndex,
                        id: sceneId,
                        status: 'running',
                        phase: 'synthesizing',
                        verifiedPct: 15,
                        detail: `Scene ${sceneIndex + 1}`,
                        provider: ev.provider,
                    }, { measurability: 'partial', activityPrefix: 'Voiceover', provider: ev.provider, force: true });
                } else if (ev.type === 'scene_cached' || ev.type === 'scene_done') {
                    if (ev.url) await tracker.recordVoiceoverUrl(sceneIndex, ev.url).catch(() => {});
                    await tracker.updateStageUnit('generateVoiceover', total, {
                        index: sceneIndex,
                        id: sceneId,
                        status: 'success',
                        phase: 'complete',
                        verifiedPct: 100,
                        detail: `Scene ${sceneIndex + 1}`,
                        url: ev.url,
                        provider: ev.provider,
                        fromCheckpoint: ev.type === 'scene_cached',
                    }, { measurability: 'partial', activityPrefix: 'Voiceover', provider: ev.provider, force: true });
                } else if (ev.type === 'scene_failed') {
                    await tracker.updateStageUnit('generateVoiceover', total, {
                        index: sceneIndex,
                        id: sceneId,
                        status: 'failure',
                        phase: 'failed',
                        verifiedPct: 0,
                        detail: `Scene ${sceneIndex + 1}`,
                        provider: ev.provider,
                        error: ev.error,
                    }, {
                        measurability: 'partial',
                        activityPrefix: 'Voiceover',
                        provider: ev.provider,
                        error: classifyPipelineError(ev.error, tracker.attempt),
                        force: true,
                    });
                }
            },
        });

        const url = result.urls[0];
        if (!url) throw new Error(`No URL returned for scene ${sceneIndex}`);
        if (process.env.REDIS_URL) {
            const redis = new Redis(process.env.REDIS_URL);
            try {
                await redis.set(`pipeline:vo:${videoId}:scene:${sceneIndex}`, url, 'EX', 60 * 60 * 24 * 7);
            } finally {
                await redis.quit();
            }
        }
        await tracker?.recordVoiceoverUrl(sceneIndex, url).catch(() => {});
        await tracker?.updateStageUnit('generateVoiceover', total, {
            index: sceneIndex,
            id: sceneId,
            status: 'success',
            phase: 'complete',
            verifiedPct: 100,
            detail: `Scene ${sceneIndex + 1}`,
            url,
            provider: 'f5',
        }, { measurability: 'partial', activityPrefix: 'Voiceover', provider: 'f5', force: true });
        console.error(`✅ [Matrix] Scene ${sceneIndex} uploaded and recorded: ${url}`);
    } catch (err) {
        await tracker?.updateStageUnit('generateVoiceover', total, {
            index: sceneIndex,
            id: sceneId,
            status: 'failure',
            phase: 'failed',
            verifiedPct: 0,
            detail: `Scene ${sceneIndex + 1}`,
            provider: 'f5',
            error: err instanceof Error ? err.message : String(err),
        }, {
            measurability: 'partial',
            activityPrefix: 'Voiceover',
            provider: 'f5',
            error: classifyPipelineError(err, tracker.attempt),
            force: true,
        }).catch(() => {});
        throw err;
    }
}

async function collectMatrixVoiceovers(videoId: string, scriptData: string): Promise<string[]> {
    const data: ScriptData = JSON.parse(scriptData);
    const total = data.script.scenes.length;
    if (!process.env.REDIS_URL) throw new Error('REDIS_URL required to collect matrix voiceovers');
    const redis = new Redis(process.env.REDIS_URL);
    try {
        const keys = Array.from({ length: total }, (_, i) => `pipeline:vo:${videoId}:scene:${i}`);
        const vals = total > 0 ? await redis.mget(...keys) : [];
        const urls: string[] = [];
        const urlsByIndex = new Map<number, string>();
        for (let i = 0; i < total; i++) {
            const u = vals[i];
            if (!u) throw new Error(`Missing voiceover URL in Redis for scene ${i} (${keys[i]})`);
            urls.push(u);
            urlsByIndex.set(i, u);
        }
        await syncLegacyVoiceoverList(urlsByIndex);
        return urls;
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
            await setJobStatus('generateVoiceover', 'running');
            await runSingleSceneVoiceover(videoId, scriptData, idx);
            await closeProgressTracker();
            process.exit(0);
        }

        if (process.env.COLLECT_ONLY === '1') {
            const parsedScript: ScriptData = JSON.parse(scriptData);
            const urls = await collectMatrixVoiceovers(videoId, scriptData);
            await setJobStatus('generateVoiceover', 'success');
            await tracker?.updateStage('generateVoiceover', {
                status: 'success',
                measurability: 'partial',
                verifiedPct: 100,
                completedUnits: urls.length,
                totalUnits: urls.length,
                currentPhase: 'complete',
                currentActivity: `Completed ${urls.length} voiceover tracks (parallel F5 matrix)`,
                provider: 'f5',
                fallbackUsed: false,
                units: urls.map((url, idx) => ({
                    index: idx,
                    id: parsedScript.script.scenes[idx]?.id || `scene-${idx + 1}`,
                    status: 'success' as const,
                    phase: 'complete',
                    verifiedPct: 100,
                    detail: `Scene ${idx + 1}`,
                    url,
                    provider: 'f5',
                })),
            }, { force: true });
            await closeProgressTracker();
            console.log(`voiceover_data=${Buffer.from(JSON.stringify(urls)).toString('hex')}`);
            process.exit(0);
        }

        await setJobStatus('generateVoiceover', 'running');
        try {
            await clearList('voiceoverUrls');
        } catch (e) {
            console.error('Non-fatal error clearing voiceoverUrls:', e);
        }

        const result = await generateNarration(videoId, scriptData);
        await setJobStatus('generateVoiceover', 'success');
        await closeProgressTracker();

        // Output for GitHub Actions (hex encoded to avoid secret detection patterns)
        console.error(`[DEBUG] About to output voiceover_data with ${result.urls?.length || 0} URLs`);
        const hex = Buffer.from(JSON.stringify(result.urls)).toString('hex');
        console.log(`voiceover_data=${hex}`);
        console.error(`[DEBUG] Wrote voiceover_data`);

        process.exit(0);
    } catch (error) {
        const isMatrixChild = process.env.SCENE_INDEX !== undefined && process.env.SCENE_INDEX !== '';
        // Matrix child failures are recorded per-unit in runSingleSceneVoiceover so sibling scenes keep the stage 'running'.
        if (!isMatrixChild) {
            await setJobStatus('generateVoiceover', 'failure').catch(() => {});
            if (tracker) {
                const existing = await tracker.getStageRecord('generateVoiceover').catch(() => null);
                await tracker.updateStage('generateVoiceover', {
                    status: 'failure',
                    measurability: 'partial',
                    verifiedPct: existing?.verifiedPct ?? 0,
                    completedUnits: existing?.completedUnits ?? 0,
                    totalUnits: existing?.totalUnits ?? 0,
                    units: existing?.units,
                    currentActivity: 'Voiceover generation failed',
                    error: classifyPipelineError(error, tracker.attempt),
                }, { force: true }).catch(() => {});
            }
        }
        await closeProgressTracker();
        console.error('❌ Voice-over generation failed:', error);
        process.exit(1);
    }
})();
