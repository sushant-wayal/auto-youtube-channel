/**
 * GitHub Actions Script: Process a Single Short (Matrix job entry point)
 * Called by: process-short matrix job
 */

import Redis from 'ioredis';
import { renderScenes } from '../../workers/video-scene-renderer/src/index';
import { generateVoiceOvers, VoiceoverCheckpointMap } from '../../workers/voice-over-generation/src/index';
import { assembleVideo } from '../../workers/video-assembler/src/index';
import { uploadToYouTube, formatYouTubeTitle } from '../../workers/youtube-upload/src/index';
import { validateConfig } from '../../shared/config';
import { getShortsPublishTimeByRank } from '../../shared/services/shorts-publish-time-service';
import CloudinaryService from '../../shared/services/cloudinary-service';
import { classifyPipelineError } from '../../shared/progress/error-classifier';
import {
    INSTAGRAM_REEL_QUEUE_KEY,
    InstagramReelQueueItem,
    normalizeCaptionForInstagram,
} from '../../shared/services/instagram-reels-service';
import type { SubstepProgress } from '../../shared/progress/types';
import { loadSceneTimings } from '../../shared/services/scene-timings-store';
import { recordVideoFeedbackMeta } from '../../shared/services/feedback-loop';
import { closeProgressTracker, getProgressTracker } from './utils/status-updater';

function getPublishTimeFromISTTime(timeIST: string, dayOffset: number = 0): string {
    const now = new Date();
    const [hours, minutes] = timeIST.split(':').map(Number);

    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);

    const targetIST = new Date(istNow);
    targetIST.setUTCHours(hours, minutes, 0, 0);
    targetIST.setUTCDate(targetIST.getUTCDate() + dayOffset);

    return new Date(targetIST.getTime() - istOffset).toISOString();
}

interface ShortScene {
    id: string;
    narration: string;
    baseDuration: number;
    holdDuration: number;
    actions: any[];
}

interface ScriptData {
    script: {
        description: string;
        tags: string[];
        shorts: Array<{
            id: string;
            hook: string;
            hookStyle?: string;
            instagramCaption?: string;
            caption?: string;
            scenes: ShortScene[];
        }>;
    };
}

/**
 * Atomically updates an existing short entry by shortIndex in Redis list,
 * or appends it if no existing entry with the same shortIndex is found.
 */
export async function saveOrUpdateShortInRedis(redis: Redis, videoId: string, shortResult: any) {
    const listKey = `pipeline:shorts:${videoId}`;
    const newEntryStr = JSON.stringify(shortResult);
    const luaScript = `
        local listKey = KEYS[1]
        local newEntry = ARGV[1]
        local targetIdx = tonumber(ARGV[2])
        local ttl = tonumber(ARGV[3])

        local items = redis.call('LRANGE', listKey, 0, -1)
        local foundIndex = -1

        for i, raw in ipairs(items) do
            local success, decoded = pcall(cjson.decode, raw)
            if success and decoded and decoded.shortIndex == targetIdx then
                foundIndex = i - 1
                break
            end
        end

        if foundIndex >= 0 then
            redis.call('LSET', listKey, foundIndex, newEntry)
        else
            redis.call('RPUSH', listKey, newEntry)
        end

        redis.call('EXPIRE', listKey, ttl)
        return 'OK'
    `;

    try {
        await redis.eval(luaScript, 1, listKey, newEntryStr, String(shortResult.shortIndex), '604800');
    } catch (evalErr) {
        console.warn('⚠️ Lua atomic update failed, falling back to read-modify-write:', evalErr);
        const rawItems = await redis.lrange(listKey, 0, -1);
        let found = false;
        const updatedItems = rawItems.map((item: string) => {
            try {
                const parsed = JSON.parse(item);
                if (parsed.shortIndex === shortResult.shortIndex) {
                    found = true;
                    return newEntryStr;
                }
            } catch {}
            return item;
        });

        if (found) {
            await redis.del(listKey);
            await redis.rpush(listKey, ...updatedItems);
        } else {
            await redis.rpush(listKey, newEntryStr);
        }
        await redis.expire(listKey, 60 * 60 * 24 * 7);
    }
}

function buildShortSubsteps(
    renderPct: number,
    voPct: number,
    assemblePct: number,
    uploadPct: number,
    failedPhase?: string
): SubstepProgress[] {
    const make = (id: string, label: string, pct: number): SubstepProgress => ({
        id,
        label,
        status: failedPhase === id ? 'failure' : pct >= 100 ? 'success' : pct > 0 ? 'running' : 'pending',
        verifiedPct: Math.max(0, Math.min(100, Math.round(pct))),
    });
    return [
        make('voiceover', 'Voiceover', voPct),
        make('render', 'Scenes', renderPct),
        make('assemble', 'Assemble', assemblePct),
        make('upload', 'YouTube', uploadPct),
    ];
}

async function processSingleShort(videoId: string, shortIndex: number, scriptData: string) {
    validateConfig(['cloudinary', 'voiceover', 'youtube']);

    const data: ScriptData = JSON.parse(scriptData);
    const shorts = data.script.shorts;

    if (shortIndex < 0 || shortIndex >= shorts.length) {
        throw new Error(`SHORT_INDEX ${shortIndex} out of range (0–${shorts.length - 1})`);
    }

    const short = shorts[shortIndex];
    const shortId = `${videoId}-short-${shortIndex}`;
    const caption = short.instagramCaption || short.caption || '';
    const hook = short.hook || '';
    const rawTitle = hook || short.scenes.find(s => s.narration)?.narration.slice(0, 60) || shortId;
    const shortTitle = formatYouTubeTitle(rawTitle, 100);
    const isAiRender = (process.env.SCENE_RENDER_METHOD || '').toLowerCase() === 'ai';
    const initialProvider = 'f5';

    console.error(`\n📱 Processing short ${shortIndex + 1}/${shorts.length}: ${hook || '(no hook)'}`);

    if (!isAiRender) {
        const hookScene = short.scenes[0];
        if (!hookScene || hookScene.id !== 'hook') {
            throw new Error(`Short ${shortIndex + 1} must have first scene with id='hook'`);
        }
        if (hookScene.narration !== '') {
            throw new Error(`Hook scene must have empty narration (short ${shortIndex + 1})`);
        }
        if (hookScene.baseDuration < 0.8 || hookScene.baseDuration > 1.5) {
            console.warn(`⚠️ Hook scene duration ${hookScene.baseDuration}s outside recommended range 0.8–1.5s`);
        }
    }

    const contentScenes = isAiRender ? short.scenes : short.scenes.slice(1);
    const tracker = getProgressTracker();
    const cpScope = `short-${shortIndex}`;
    const stopHeartbeat = tracker?.startShortHeartbeat(shortIndex);

    // Voice-first weights inside a single short: Voiceover 25%, Render 35%, Assemble 25%, Upload 15%
    let renderPct = 0;
    let voPct = 0;
    let assemblePct = 0;
    let uploadPct = 0;
    let currentPhase = 'voiceover';
    let currentActivity = `Generating voiceover for ${short.scenes.length} scene(s)...`;
    let activeProvider = initialProvider;
    let fallbackUsed = false;

    const flushShort = async (opts?: {
        force?: boolean;
        status?: 'running' | 'retrying' | 'success' | 'failure';
        activeUnitBasePct?: number;
        activeUnitSpanPct?: number;
        phaseStartedAt?: string;
        expectedPhaseDurationMs?: number;
        youtubeId?: string;
        videoUrl?: string;
        scheduledPublishTime?: string;
        rank?: number;
        error?: string;
        errorRetryable?: boolean;
    }) => {
        if (!tracker) return;
        const verifiedPct =
            voPct * 0.25 +
            renderPct * 0.35 +
            assemblePct * 0.25 +
            uploadPct * 0.15;
        await tracker.updateShort({
            shortIndex,
            shortId,
            status: opts?.status || 'running',
            verifiedPct,
            activeUnitBasePct: opts?.activeUnitBasePct,
            activeUnitSpanPct: opts?.activeUnitSpanPct,
            phaseStartedAt: opts?.phaseStartedAt,
            expectedPhaseDurationMs: opts?.expectedPhaseDurationMs,
            currentPhase,
            currentActivity,
            provider: activeProvider,
            fallbackUsed,
            substeps: buildShortSubsteps(renderPct, voPct, assemblePct, uploadPct, opts?.status === 'failure' ? currentPhase : undefined),
            hook,
            caption,
            youtubeId: opts?.youtubeId,
            videoUrl: opts?.videoUrl,
            scheduledPublishTime: opts?.scheduledPublishTime,
            rank: opts?.rank,
            error: opts?.error,
            errorRetryable: opts?.errorRetryable,
        }, { minIntervalMs: opts?.force ? 0 : 1200, force: opts?.force });
    };

    try {
        await flushShort({ force: true });

        // ── 1. Generate voice-overs FIRST (0% -> 25%) ─────────────────────────
        currentPhase = 'voiceover';
        const allNarrations = short.scenes.map(scene => scene.narration);
        const sceneIds = short.scenes.map((scene, idx) => scene.id || `scene-${idx + 1}`);
        const voCheckpoints: VoiceoverCheckpointMap = {};
        if (tracker) {
            const stored = await tracker.getAllCheckpoints(`${cpScope}:vo`);
            for (const [k, cp] of Object.entries(stored)) {
                const idx = parseInt(k.replace('vo-', ''), 10);
                if (!isNaN(idx) && cp.url && cp.textHash) {
                    voCheckpoints[idx] = { url: cp.url, provider: cp.provider || initialProvider, textHash: cp.textHash };
                }
            }
        }

        let voDone = 0;
        const totalVo = allNarrations.length;
        const { urls: voiceovers, providerUsed, fallbackUsed: voFallback } = await generateVoiceOvers({
            perSceneNarration: allNarrations,
            sceneIds,
            videoId: shortId,
            voice: 'Puck',
            isShort: true,
            checkpoints: voCheckpoints,
            onProgress: async (ev) => {
                activeProvider = ev.provider;
                if (ev.type === 'scene_done' || ev.type === 'scene_cached') {
                    voDone++;
                    voPct = (voDone / Math.max(1, totalVo)) * 100;
                    if (ev.url && ev.textHash && ev.type === 'scene_done') {
                        await tracker?.saveCheckpoint(`${cpScope}:vo`, `vo-${ev.index}`, {
                            url: ev.url,
                            provider: ev.provider,
                            textHash: ev.textHash,
                        });
                    }
                    currentActivity = `Voiceover ${voDone}/${totalVo} tracks (${ev.provider.toUpperCase()})`;
                    await flushShort({ force: true });
                } else if (ev.type === 'scene_start') {
                    const base = (voDone / Math.max(1, totalVo)) * 25;
                    currentActivity = `Synthesizing track ${ev.index + 1}/${totalVo} (${ev.provider.toUpperCase()})...`;
                    await flushShort({
                        activeUnitBasePct: base,
                        activeUnitSpanPct: (0.75 / Math.max(1, totalVo)) * 25,
                        phaseStartedAt: new Date().toISOString(),
                        expectedPhaseDurationMs: 25_000,
                    });
                }
            },
        });
        activeProvider = providerUsed;
        fallbackUsed = voFallback;
        voPct = 100;
        await flushShort({ force: true });

        // ── 2. Render scenes using measured voiceover timings (25% -> 60%) ───
        currentPhase = 'render';
        const timingRecords = await Promise.all(
            sceneIds.map(id => loadSceneTimings(shortId, id).catch(() => null))
        );
        const measuredDurations = timingRecords.map(r => r?.durationSec ?? null);
        const wordTimingsByScene = timingRecords.map(r => r?.wordTimings);

        let clips: string[];
        let timings: number[];
        let animationStopTimes: number[];
        let perSceneSoundEvents: any[];

        const renderCp = tracker ? await tracker.getCheckpoint(cpScope, 'render') : null;
        if (renderCp?.extra && Array.isArray(renderCp.extra.urls)) {
            clips = renderCp.extra.urls as string[];
            timings = (renderCp.extra.timings as number[]) || [];
            animationStopTimes = (renderCp.extra.animationStopTimes as number[]) || [];
            perSceneSoundEvents = (renderCp.extra.perSceneSoundEvents as any[]) || [];
            renderPct = 100;
            currentActivity = `Restored ${clips.length} rendered scenes from checkpoint`;
            await flushShort({ force: true });
        } else {
            const totalScenes = short.scenes.length;
            let scenesDone = 0;
            const rendered = await renderScenes({
                scenes: short.scenes,
                isShort: true,
                videoId: shortId,
                measuredDurations,
                wordTimingsByScene,
                onProgress: async (ev) => {
                    if (ev.type === 'scene_cached' || ev.type === 'scene_done') {
                        scenesDone++;
                        renderPct = (scenesDone / Math.max(1, totalScenes)) * 100;
                        currentActivity = `Rendered ${scenesDone}/${totalScenes} scenes`;
                        await flushShort({ force: true });
                    } else if (ev.type === 'render_prep') {
                        const sub = isAiRender ? 0.28 : 0.03;
                        const base = 25 + ((scenesDone + sub) / Math.max(1, totalScenes)) * 35;
                        renderPct = ((scenesDone + sub) / Math.max(1, totalScenes)) * 100;
                        currentActivity = `Scene ${ev.sceneIndex + 1}/${totalScenes}: launching renderer...`;
                        await flushShort({
                            force: true,
                            activeUnitBasePct: base,
                            activeUnitSpanPct: (0.02 / Math.max(1, totalScenes)) * 35,
                            phaseStartedAt: new Date().toISOString(),
                            expectedPhaseDurationMs: 8_000,
                        });
                    } else if (ev.type === 'upload' && (ev.uploadRatio ?? 0) === 0) {
                        const base = 25 + ((scenesDone + 0.9) / Math.max(1, totalScenes)) * 35;
                        currentActivity = `Scene ${ev.sceneIndex + 1}/${totalScenes}: uploading clip...`;
                        await flushShort({
                            activeUnitBasePct: base,
                            activeUnitSpanPct: (0.09 / Math.max(1, totalScenes)) * 35,
                            phaseStartedAt: new Date().toISOString(),
                            expectedPhaseDurationMs: 10_000,
                        });
                    } else if (ev.type === 'frames' && ev.totalFrames) {
                        const subOffset = isAiRender ? 0.30 : 0.05;
                        const frameWeight = isAiRender ? 0.45 : 0.65;
                        const sub = ev.frame! / ev.totalFrames;
                        renderPct = ((scenesDone + subOffset + sub * frameWeight) / Math.max(1, totalScenes)) * 100;
                        currentActivity = `Scene ${ev.sceneIndex + 1}/${totalScenes}: frames ${ev.frame}/${ev.totalFrames}`;
                        await flushShort();
                    } else if (ev.type === 'encode') {
                        const encodeBase = isAiRender ? 0.75 : 0.70;
                        const encodeSpan = isAiRender ? 0.15 : 0.20;
                        renderPct = ((scenesDone + encodeBase + (ev.encodeRatio ?? 0) * encodeSpan) / Math.max(1, totalScenes)) * 100;
                        currentActivity = `Scene ${ev.sceneIndex + 1}/${totalScenes}: encoding MP4 (${Math.round((ev.encodeRatio ?? 0) * 100)}%)`;
                        await flushShort();
                    } else if (ev.type === 'upload' && (ev.uploadRatio ?? 0) > 0) {
                        renderPct = ((scenesDone + 0.9 + Math.min(1, ev.uploadRatio ?? 0) * 0.1) / Math.max(1, totalScenes)) * 100;
                        currentActivity = `Scene ${ev.sceneIndex + 1}/${totalScenes}: uploading (${Math.round((ev.uploadRatio ?? 0) * 100)}%)`;
                        await flushShort();
                    } else if (ev.type === 'ai_html') {
                        const base = 25 + ((scenesDone + 0.05) / Math.max(1, totalScenes)) * 35;
                        currentActivity = `Scene ${ev.sceneIndex + 1}/${totalScenes}: generating AI graphics...`;
                        await flushShort({
                            force: true,
                            activeUnitBasePct: base,
                            activeUnitSpanPct: (0.25 / Math.max(1, totalScenes)) * 35,
                            phaseStartedAt: new Date().toISOString(),
                            expectedPhaseDurationMs: 35_000,
                        });
                    }
                },
            });
            clips = rendered.urls;
            timings = rendered.timings;
            animationStopTimes = rendered.animationStopTimes;
            perSceneSoundEvents = rendered.perSceneSoundEvents;
            renderPct = 100;
            await tracker?.saveCheckpoint(cpScope, 'render', {
                extra: { urls: clips, timings, animationStopTimes, perSceneSoundEvents },
            });
            await flushShort({ force: true });
        }

        // ── 3. Assemble (60% -> 85%) ──────────────────────────────────────────
        currentPhase = 'assemble';
        let assembledUrl: string;
        const assembleCp = tracker ? await tracker.getCheckpoint(cpScope, 'assemble') : null;
        if (assembleCp?.url) {
            assembledUrl = assembleCp.url;
            assemblePct = 100;
            currentActivity = 'Restored assembled short from checkpoint';
            await flushShort({ force: true });
        } else {
            const contentNarrations = contentScenes.map(scene => scene.narration);
            const fullNarration = contentNarrations.join(' ');
            const assembled = await assembleVideo({
                jobId: shortId,
                videoId: shortId,
                narration: fullNarration,
                perSceneNarration: allNarrations,
                narrationAudios: voiceovers,
                clips,
                clipTimings: timings,
                animationStopTimes,
                perSceneSoundEvents,
                isShort: true,
                voiceoverProvider: process.env.VOICEOVER_PROVIDER,
                onProgress: async (ev) => {
                    assemblePct = ev.verifiedPct;
                    currentActivity = ev.activity;
                    const isStart = ev.phaseRatio === undefined || ev.phaseRatio === 0;
                    const base = 60 + (assemblePct / 100) * 25;
                    const estSpan = isStart && ev.phase !== 'complete'
                        ? Math.max(0, Math.min(4, 84.5 - base))
                        : undefined;
                    await flushShort({
                        force: ev.phase === 'complete',
                        activeUnitBasePct: estSpan ? base : undefined,
                        activeUnitSpanPct: estSpan,
                        phaseStartedAt: estSpan ? new Date().toISOString() : undefined,
                        expectedPhaseDurationMs: estSpan ? (ev.phase === 'branding' ? 30_000 : 12_000) : undefined,
                    });
                },
            });
            assembledUrl = assembled.outputUrl;
            assemblePct = 100;
            await tracker?.saveCheckpoint(cpScope, 'assemble', { url: assembledUrl });
            await flushShort({ force: true });
        }

        // ── 4. Upload to YouTube (85% -> 100%) ────────────────────────────────
        currentPhase = 'upload';
        const shortsRank = Math.min(shortIndex, 4);
        const shortsTime = await getShortsPublishTimeByRank(shortsRank);
        const scheduledPublishTime = getPublishTimeFromISTTime(shortsTime, 0);
        const uploadCp = tracker ? await tracker.getCheckpoint(cpScope, 'upload') : null;

        const { videoId: youtubeId } = await uploadToYouTube({
            videoUrl: assembledUrl,
            isShort: true,
            title: shortTitle,
            description: data.script.description,
            tags: data.script.tags,
            privacyStatus: 'private',
            scheduledPublishTime,
            existingYoutubeId: uploadCp?.youtubeId,
            onYoutubeIdCreated: async (ytId) => {
                await tracker?.saveCheckpoint(cpScope, 'upload', { youtubeId: ytId });
            },
            onProgress: async (ev) => {
                uploadPct = ev.verifiedPct;
                currentActivity = ev.activity;
                const base = 85 + (uploadPct / 100) * 15;
                const estSpan =
                    ev.phase === 'download_assets'
                        ? Math.max(0, 87.5 - base)
                        : ev.phase === 'playlist_prep'
                            ? Math.max(0, 88 - base)
                            : ev.phase === 'yt_upload' && ev.verifiedPct <= 21
                                ? Math.max(0, 97 - base)
                                : ev.phase === 'playlist_add'
                                    ? Math.max(0, 99 - base)
                                    : undefined;
                const estMs =
                    ev.phase === 'download_assets' ? 8_000 :
                        ev.phase === 'yt_upload' ? 20_000 : 5_000;
                await flushShort({
                    force: ev.phase === 'complete',
                    activeUnitBasePct: estSpan ? base : undefined,
                    activeUnitSpanPct: estSpan,
                    phaseStartedAt: estSpan ? new Date().toISOString() : undefined,
                    expectedPhaseDurationMs: estSpan ? estMs : undefined,
                });
            },
        });

        uploadPct = 100;
        currentPhase = 'complete';
        currentActivity = `Uploaded & scheduled (${shortsTime} IST)`;

        const result = {
            shortIndex,
            shortId,
            youtubeId,
            videoUrl: assembledUrl,
            scheduledPublishTime,
            rank: shortsRank + 1,
            caption,
            hook,
            hookStyle: short.hookStyle,
            status: 'success' as const,
        };

        await flushShort({
            force: true,
            status: 'success',
            youtubeId,
            videoUrl: assembledUrl,
            scheduledPublishTime,
            rank: shortsRank + 1,
        });

        try {
            const redis = new Redis(process.env.REDIS_URL!);
            let instagramMeta: {
                instagramStatus: 'queued' | 'published';
                instagramMediaId?: string;
                instagramPermalink?: string;
                instagramPublishedAt?: string;
            } = { instagramStatus: 'queued' };

            const existingQueueRaw = await redis.hget(INSTAGRAM_REEL_QUEUE_KEY, shortId);
            let existingQueue: InstagramReelQueueItem | null = null;
            if (existingQueueRaw) {
                try {
                    existingQueue = JSON.parse(existingQueueRaw);
                } catch {}
            }

            if (existingQueue?.status === 'published') {
                instagramMeta = {
                    instagramStatus: 'published',
                    instagramMediaId: existingQueue.mediaId,
                    instagramPermalink: existingQueue.permalink,
                    instagramPublishedAt: existingQueue.publishedAt,
                };
                console.error(`📸 Short ${shortIndex} already published as Instagram Reel (${existingQueue.mediaId || 'unknown'}); skipping re-enqueue.`);
            } else {
                const queueItem: InstagramReelQueueItem = {
                    shortId,
                    videoId,
                    shortIndex,
                    videoUrl: assembledUrl,
                    caption: normalizeCaptionForInstagram(caption),
                    scheduledPublishTime,
                    shareToFeed: process.env.IG_SHARE_TO_FEED !== 'false',
                    status: 'pending',
                    attempts: 0,
                    enqueuedAt: new Date().toISOString(),
                };
                await redis.hset(INSTAGRAM_REEL_QUEUE_KEY, shortId, JSON.stringify(queueItem));
                await redis.expire(INSTAGRAM_REEL_QUEUE_KEY, 60 * 60 * 24 * 30);
                console.error(`📸 Queued short ${shortIndex} for Instagram Reel publish at ${scheduledPublishTime}`);
            }

            Object.assign(result, instagramMeta);
            await saveOrUpdateShortInRedis(redis, videoId, result);
            await recordVideoFeedbackMeta(redis, youtubeId, {
                kind: 'short',
                videoId,
                shortId,
                hookStyle: short.hookStyle || 'unknown',
                hook,
                ts: Date.now(),
            });
            await redis.quit();
            console.error(`✅ Short ${shortIndex} result & hook-style feedback meta stored in Redis`);
        } catch (redisErr) {
            console.error(`⚠️  Could not store short result or Instagram queue item in Redis (non-fatal):`, redisErr);
        }

        try {
            const cloudinaryService = CloudinaryService.getInstance();
            await cloudinaryService.deleteFilesByUrls([...clips, ...voiceovers]);
            console.error(`🧹 Cleaned up intermediate Cloudinary clips for short ${shortIndex + 1}`);
        } catch (cleanupErr) {
            console.error(`⚠️ Non-fatal Cloudinary cleanup error for short ${shortIndex + 1}:`, cleanupErr);
        }

        return result;
    } catch (err: any) {
        const errInfo = classifyPipelineError(err, tracker?.attempt || 1);
        await flushShort({
            force: true,
            status: 'failure',
            error: errInfo.message,
            errorRetryable: errInfo.retryable,
        }).catch(() => {});
        throw err;
    } finally {
        stopHeartbeat?.();
    }
}

// ── Main ──────────────────────────────────────────────────────────────────────
(async () => {
    try {
        const videoId = process.argv[2];
        const shortIndexStr = process.env.SHORT_INDEX;
        const scriptData = process.env.SCRIPT_DATA;

        if (!videoId || shortIndexStr === undefined || !scriptData) {
            throw new Error('Missing required inputs: videoId (CLI arg), SHORT_INDEX (env), SCRIPT_DATA (env)');
        }

        const shortIndex = parseInt(shortIndexStr, 10);
        if (isNaN(shortIndex)) {
            throw new Error(`Invalid SHORT_INDEX: "${shortIndexStr}"`);
        }

        if (process.env.REDIS_URL) {
            try {
                const redis = new Redis(process.env.REDIS_URL);
                await saveOrUpdateShortInRedis(redis, videoId, {
                    shortIndex,
                    shortId: `${videoId}-short-${shortIndex}`,
                    status: 'running',
                });
                await redis.hset('pipeline:status:jobs', 'shortsProcessing', 'running');
                await redis.expire('pipeline:status:jobs', 60 * 60 * 24 * 7);
                await redis.quit();
            } catch (e) {
                console.error('⚠️ Could not mark short as running in Redis:', e);
            }
        }

        const result = await processSingleShort(videoId, shortIndex, scriptData);
        await closeProgressTracker();
        console.log(JSON.stringify(result, null, 2));
        process.exit(0);
    } catch (error: any) {
        console.error('❌ Short processing failed:', error);
        if (process.env.REDIS_URL) {
            try {
                const videoId = process.argv[2];
                const shortIndexStr = process.env.SHORT_INDEX;
                const shortIndex = shortIndexStr !== undefined ? parseInt(shortIndexStr, 10) : -1;
                const redis = new Redis(process.env.REDIS_URL);
                if (videoId && shortIndex >= 0) {
                    const failureResult = {
                        shortIndex,
                        shortId: `${videoId}-short-${shortIndex}`,
                        status: 'failure',
                        error: error?.message || 'Short processing failed',
                    };
                    await saveOrUpdateShortInRedis(redis, videoId, failureResult);
                }
                await redis.quit();
                console.error(`⚠️ Recorded failure for short ${shortIndex} to Redis`);
            } catch (redisErr) {
                console.error('⚠️ Could not store short failure to Redis:', redisErr);
            }
        }
        await closeProgressTracker();
        process.exit(1);
    }
})();
