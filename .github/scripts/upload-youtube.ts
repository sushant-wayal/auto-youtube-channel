/**
 * GitHub Actions Script: Upload to YouTube
 * Called by: upload-youtube job
 */

import {
    formatYouTubeTitle,
    uploadToYouTube,
    YouTubeUploadProgressEvent,
} from '../../workers/youtube-upload/src/index';
import { config, validateConfig } from '../../shared/config';
import { getLongFormPublishTime } from '../../shared/services/shorts-publish-time-service';
import { classifyPipelineError } from '../../shared/progress/error-classifier';
import type { SubstepProgress } from '../../shared/progress/types';
import {
    closeProgressTracker,
    getProgressTracker,
    setJobStatus,
    setMetadata,
} from './utils/status-updater';
import { SeriesManager } from '../../shared/services/series-manager';
import {
    ContentBucket,
    EvidenceSource,
    VideoFormat,
    buildSourcesDescriptionBlock,
    isSpecialFormat,
    normalizeVideoFormat,
} from '../../shared/services/content-formats';
import {
    BUCKET_HISTORY_LIST_KEY,
    markResearchUsed,
} from '../../workers/idea-selector/src/lib/research-grounder';
import { recordVideoFeedbackMeta } from '../../shared/services/feedback-loop';
import Redis from 'ioredis';
import fs from 'fs';

interface ScriptData {
    videoId?: string;
    format?: VideoFormat;
    contentType?: ContentBucket;
    curiosityAngle?: string;
    sourceUrls?: string[];
    evidenceDossier?: EvidenceSource[];
    researchKeys?: string[];
    script: {
        format?: VideoFormat;
        title: string;
        description: string;
        tags: string[];
        critiqueSummary?: {
            weakest?: string;
        };
        scenes: Array<{
            sceneTitle?: string;
            narration: string;
        }>;
    };
    seriesContext?: {
        seriesId: string;
        seriesTitle: string;
        episodeId: string;
        topic: string;
    };
}

/**
 * Calculate publish time from IST time string
 * @param timeIST Time in HH:MM format (IST)
 * @param dayOffset Number of days to offset from today (0 = today, 1 = tomorrow)
 */
function getPublishTimeFromISTTime(timeIST: string, dayOffset: number = 0): string {
    const now = new Date();
    const [hours, minutes] = timeIST.split(':').map(Number);

    // IST is UTC+5:30
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);

    // Set to target time IST (use UTC setters so shifted-epoch math is host-TZ independent)
    const targetIST = new Date(istNow);
    targetIST.setUTCHours(hours, minutes, 0, 0);

    // Add day offset
    targetIST.setUTCDate(targetIST.getUTCDate() + dayOffset);

    // Convert back to UTC for YouTube API
    const utcPublishTime = new Date(targetIST.getTime() - istOffset);

    return utcPublishTime.toISOString();
}

function buildUploadSubsteps(
    phase: YouTubeUploadProgressEvent['phase'] | 'init',
    verifiedPct: number,
    hasThumb: boolean
): SubstepProgress[] {
    const steps: Array<{ id: string; label: string; threshold: number; skip?: boolean }> = [
        { id: 'download_assets', label: 'Download Media', threshold: 15 },
        { id: 'yt_upload', label: 'YouTube Video Upload', threshold: 85 },
        { id: 'set_thumbnail', label: 'Attach Thumbnail', threshold: 95, skip: !hasThumb },
        { id: 'complete', label: 'Finalize Metadata', threshold: 100 },
    ];
    return steps.map((s, idx) => {
        if (s.skip) {
            return { id: s.id, label: s.label, status: 'skipped', verifiedPct: 0, detail: 'No thumbnail available' };
        }
        const prev = idx === 0 ? 0 : steps[idx - 1].threshold;
        const done = verifiedPct >= s.threshold;
        const active = !done && (phase === s.id || (verifiedPct >= prev && verifiedPct < s.threshold));
        const localPct = done
            ? 100
            : active
                ? Math.max(0, Math.min(99, Math.round(((verifiedPct - prev) / Math.max(1, s.threshold - prev)) * 100)))
                : 0;
        return {
            id: s.id,
            label: s.label,
            status: done ? 'success' : active ? 'running' : 'pending',
            verifiedPct: localPct,
        };
    });
}

async function uploadVideo(videoUrl: string, scriptData: string, thumbnailUrl?: string, sceneDurationsEncoded?: string) {
    validateConfig(['youtube']);

    const data: ScriptData = JSON.parse(scriptData);
    const videoTitle = formatYouTubeTitle(data.script.title, 100);

    console.error(`📤 Uploading video to YouTube: ${videoTitle} (${videoTitle.length}/100 chars)`);
    if (thumbnailUrl) {
        console.error(`🖼️  Thumbnail URL: ${thumbnailUrl}`);
    }

    // Extract scene titles and durations for timestamp generation
    let sceneTitles: string[] | undefined;
    let sceneDurations: number[] | undefined;

    if (sceneDurationsEncoded) {
        try {
            const decoded = Buffer.from(sceneDurationsEncoded, 'hex').toString('utf-8');
            sceneDurations = JSON.parse(decoded);

            // Extract scene titles from script
            sceneTitles = data.script.scenes.map(scene => {
                if (scene.sceneTitle) {
                    return scene.sceneTitle;
                }
                const narration = scene.narration.replace(/\[PAUSE=.*?\]/g, '').trim();
                const firstSentence = narration.split(/[.!?]/)[0] || narration;
                return firstSentence.length > 60
                    ? firstSentence.substring(0, 57) + '...'
                    : firstSentence;
            });

            const hasIntro = config.branding.enableIntroOutro;
            const hasOutro = config.branding.enableIntroOutro;
            if (sceneTitles && sceneDurations) {
                console.error(`📊 Scene metadata: ${sceneTitles.length} titles, ${sceneDurations.length} durations`);
                console.error(`📊 Branding intro/outro: ${hasIntro ? `enabled (${config.branding.introDurationSec}s/${config.branding.outroDurationSec}s)` : 'disabled'}`);
            }
        } catch (error) {
            console.error(`⚠️ Failed to parse scene durations:`, error);
            sceneTitles = undefined;
            sceneDurations = undefined;
        }
    }

    const longFormTime = await getLongFormPublishTime();
    const scheduledPublishTime = getPublishTimeFromISTTime(longFormTime, 0);
    console.error(`📅 Scheduling long-form video for ${longFormTime} IST (${scheduledPublishTime})`);

    const tracker = getProgressTracker();
    const existingCp = tracker ? await tracker.getCheckpoint('uploadYoutube', 'main') : null;
    const hasThumb = Boolean(thumbnailUrl);
    let currentActivity = existingCp?.youtubeId
        ? `Resuming from checkpoint (YouTube ID ${existingCp.youtubeId})...`
        : 'Preparing YouTube upload...';
    const stopHeartbeat = tracker?.startStageHeartbeat('uploadYoutube', () => currentActivity);
    const stageStartMs = Date.now();

    try {
        await tracker?.updateStage('uploadYoutube', {
            status: 'running',
            measurability: 'direct',
            verifiedPct: existingCp?.youtubeId ? 85 : 0,
            completedUnits: existingCp?.youtubeId ? 2 : 0,
            totalUnits: 4,
            currentPhase: existingCp?.youtubeId ? 'set_thumbnail' : 'download_assets',
            currentActivity,
            restoredFromCheckpointCount: existingCp?.youtubeId ? 1 : 0,
            substeps: buildUploadSubsteps('init', existingCp?.youtubeId ? 85 : 0, hasThumb),
        }, { force: true });

        const sourcesBlock = buildSourcesDescriptionBlock(data.evidenceDossier, data.sourceUrls);
        const baseDescription = data.script.description || '';
        const description = sourcesBlock
            ? `${baseDescription}\n\n${sourcesBlock}`.slice(0, 4200)
            : baseDescription;
        const hasIntro = config.branding.enableIntroOutro;
        const hasOutro = config.branding.enableIntroOutro;
        const result = await uploadToYouTube({
            videoUrl,
            isShort: false,
            title: videoTitle,
            description,
            tags: data.script.tags,
            thumbnailUrl: thumbnailUrl || undefined,
            privacyStatus: 'private',
            scheduledPublishTime,
            sceneTitles,
            sceneDurations,
            hasIntro,
            introDuration: hasIntro ? config.branding.introDurationSec : 0,
            introTitle: 'Intro',
            hasOutro,
            outroDuration: hasOutro ? config.branding.outroDurationSec : 0,
            outroTitle: 'Outro',
            seriesTitle: data.seriesContext?.seriesTitle,
            existingYoutubeId: existingCp?.youtubeId,
            thumbnailAlreadySet: existingCp?.thumbnailSet,
            playlistAlreadyAdded: existingCp?.playlistAdded,
            onYoutubeIdCreated: async (ytId) => {
                await setMetadata({ youtubeId: ytId });
                await tracker?.saveCheckpoint('uploadYoutube', 'main', {
                    youtubeId: ytId,
                    thumbnailSet: false,
                    playlistAdded: false,
                });
            },
            onProgress: async (ev) => {
                if (!tracker) return;
                currentActivity = ev.activity;
                if (ev.thumbnailAttached && ev.youtubeId) {
                    await tracker.saveCheckpoint('uploadYoutube', 'main', {
                        youtubeId: ev.youtubeId,
                        thumbnailSet: true,
                        playlistAdded: existingCp?.playlistAdded ?? false,
                    });
                }
                const substeps = buildUploadSubsteps(ev.phase, ev.verifiedPct, hasThumb);
                const completedSub = substeps.filter(s => s.status === 'success').length;
                const isMilestone = ev.phase !== 'yt_upload' || ev.verifiedPct >= 85 || ev.verifiedPct <= 21;
                const phaseEstimate =
                    ev.phase === 'download_assets'
                        ? { span: Math.max(0, (ev.verifiedPct >= 10 ? 15 : 12) - ev.verifiedPct), expectedMs: ev.verifiedPct >= 10 ? 5_000 : 12_000 }
                        : ev.phase === 'playlist_prep'
                            ? { span: Math.max(0, 19 - ev.verifiedPct), expectedMs: 5_000 }
                            : ev.phase === 'yt_upload' && ev.verifiedPct <= 21
                                ? { span: Math.max(0, 84 - ev.verifiedPct), expectedMs: 30_000 }
                                : ev.phase === 'set_thumbnail' && ev.verifiedPct < 94
                                    ? { span: Math.max(0, 94 - ev.verifiedPct), expectedMs: 8_000 }
                                    : ev.phase === 'playlist_add'
                                        ? { span: Math.max(0, 99 - ev.verifiedPct), expectedMs: 5_000 }
                                        : ev.phase === 'complete' && ev.verifiedPct < 100
                                            ? { span: Math.max(0, 99 - ev.verifiedPct), expectedMs: 3_000 }
                                            : null;
                await tracker.updateStage('uploadYoutube', {
                    status: 'running',
                    measurability: 'direct',
                    verifiedPct: ev.verifiedPct,
                    activeUnitBasePct: phaseEstimate && phaseEstimate.span > 0 ? ev.verifiedPct : undefined,
                    activeUnitSpanPct: phaseEstimate && phaseEstimate.span > 0 ? phaseEstimate.span : undefined,
                    phaseStartedAt: phaseEstimate && phaseEstimate.span > 0 ? new Date().toISOString() : undefined,
                    expectedPhaseDurationMs: phaseEstimate && phaseEstimate.span > 0 ? phaseEstimate.expectedMs : undefined,
                    completedUnits: completedSub,
                    totalUnits: 4,
                    currentPhase: ev.phase,
                    currentActivity: ev.activity,
                    substeps,
                }, isMilestone ? { force: true } : { throttleKey: 'uploadYoutube:bytes', minIntervalMs: 1200 });
            },
        });

        console.error(`✅ Uploaded to YouTube: ${result.videoId}`);

        if (process.env.REDIS_URL) {
            try {
                const redis = new Redis(process.env.REDIS_URL);
                const resolvedFormat = normalizeVideoFormat(data.format || data.script.format);
                const resolvedBucket: ContentBucket = data.seriesContext
                    ? 'series'
                    : (data.contentType === 'format' || isSpecialFormat(resolvedFormat))
                        ? 'format'
                        : 'standalone';
                const nowMs = Date.now();
                await redis.rpush(
                    BUCKET_HISTORY_LIST_KEY,
                    JSON.stringify({ bucket: resolvedBucket, format: resolvedFormat, videoId: result.videoId, ts: nowMs })
                );
                await redis.ltrim(BUCKET_HISTORY_LIST_KEY, -30, -1);
                // Refresh 14-day research cooldown from actual publish time.
                const usedKeys = [
                    ...(data.researchKeys || []),
                    ...(data.sourceUrls || []),
                    ...(data.evidenceDossier || []).map(s => s.url),
                ].filter(Boolean);
                if (usedKeys.length > 0) {
                    await markResearchUsed(redis, usedKeys, nowMs);
                }
                await recordVideoFeedbackMeta(redis, result.videoId, {
                    kind: 'long',
                    videoId: data.videoId || result.videoId,
                    format: resolvedFormat,
                    contentType: resolvedBucket,
                    ...(data.curiosityAngle ? { curiosityAngle: data.curiosityAngle } : {}),
                    ...(sceneTitles?.length ? { sceneTitles } : {}),
                    ...(sceneDurations?.length ? { sceneDurations } : {}),
                    introDurationSec: hasIntro ? config.branding.introDurationSec : 0,
                    ...(data.script.critiqueSummary?.weakest ? { weakestCritique: data.script.critiqueSummary.weakest } : {}),
                    ts: nowMs,
                });
                await redis.quit();
                console.error(`⚖️ Recorded publish bucket [${resolvedBucket}:${resolvedFormat}], feedback meta & refreshed ${usedKeys.length} research cooldown key(s).`);
            } catch (histErr) {
                console.warn('⚠️ Failed to record bucket history / research cooldown (non-fatal):', histErr);
            }
        }

        if (data.seriesContext) {
            console.error(`📺 Video is part of series "${data.seriesContext.seriesTitle}". Completing episode...`);
            let completedDirectly = false;
            try {
                const sm = new SeriesManager();
                await sm.completeEpisode(
                    data.seriesContext.seriesId,
                    data.seriesContext.episodeId,
                    data.seriesContext.topic,
                    result.videoId
                );
                await sm.close();
                completedDirectly = true;
                console.error(`✅ Series episode completed directly in Redis via SeriesManager.`);
            } catch (directErr) {
                console.error(`⚠️ Direct Redis series completion failed, falling back to webhook:`, directErr);
            }

            if (!completedDirectly) {
                const websiteDomain = process.env.WEBSITE_DOMAIN || 'http://localhost:3000';
                try {
                    const webhookRes = await fetch(`${websiteDomain}/api/series/complete-episode`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            seriesId: data.seriesContext.seriesId,
                            episodeId: data.seriesContext.episodeId,
                            topic: data.seriesContext.topic,
                            videoId: result.videoId
                        })
                    });
                    if (webhookRes.ok) {
                        console.error(`✅ Series completion webhook triggered successfully.`);
                    } else {
                        console.error(`⚠️ Webhook failed with status: ${webhookRes.status}`);
                    }
                } catch (e) {
                    console.error(`⚠️ Failed to trigger series webhook:`, e);
                }
            }
        }

        await tracker?.recordDurationMetric('uploadYoutube', Date.now() - stageStartMs);
        await tracker?.updateStage('uploadYoutube', {
            status: 'success',
            measurability: 'direct',
            verifiedPct: 100,
            completedUnits: 4,
            totalUnits: 4,
            currentPhase: 'complete',
            currentActivity: `Published on YouTube (${result.videoId})`,
            substeps: buildUploadSubsteps('complete', 100, hasThumb),
        }, { force: true });

        return result;
    } finally {
        stopHeartbeat?.();
    }
}

// Main execution
(async () => {
    const tracker = getProgressTracker();
    try {
        const videoUrlEncoded = process.env.VIDEO_URL;
        const scriptData = process.env.SCRIPT_DATA;
        const thumbnailUrlEncoded = process.env.THUMBNAIL_URL; // Optional
        const sceneDurationsEncoded = process.env.SCENE_DURATIONS; // Optional for timestamps

        if (!videoUrlEncoded || !scriptData) {
            throw new Error('Missing required: VIDEO_URL (env) or SCRIPT_DATA (env)');
        }

        // Decode hex values
        const videoUrl = Buffer.from(videoUrlEncoded, 'hex').toString('utf-8');
        const thumbnailUrl = thumbnailUrlEncoded && thumbnailUrlEncoded.length > 0
            ? Buffer.from(thumbnailUrlEncoded, 'hex').toString('utf-8')
            : undefined;

        console.error(`[DEBUG] Thumbnail URL encoded: ${thumbnailUrlEncoded || '(empty)'}`);
        console.error(`[DEBUG] Thumbnail URL decoded: ${thumbnailUrl || '(none)'}`);
        console.error(`[DEBUG] Scene durations: ${sceneDurationsEncoded ? 'present' : 'not available'}`);

        await setJobStatus('uploadYoutube', 'running');
        const result = await uploadVideo(videoUrl, scriptData, thumbnailUrl, sceneDurationsEncoded);
        await setMetadata({ youtubeId: result.videoId });
        await setJobStatus('uploadYoutube', 'success');
        await closeProgressTracker();

        // Output for GitHub Actions
        console.log(`youtube_id=${result.videoId}`);

        process.exit(0);
    } catch (error) {
        await setJobStatus('uploadYoutube', 'failure').catch(() => {});
        if (tracker) {
            const existing = await tracker.getStageRecord('uploadYoutube').catch(() => null);
            await tracker.updateStage('uploadYoutube', {
                status: 'failure',
                measurability: 'direct',
                verifiedPct: existing?.verifiedPct ?? 0,
                completedUnits: existing?.completedUnits ?? 0,
                totalUnits: 4,
                currentActivity: 'YouTube upload failed',
                error: classifyPipelineError(error, tracker.attempt),
            }, { force: true }).catch(() => {});
        }
        await closeProgressTracker();
        console.error('❌ YouTube upload failed:', error);
        process.exit(1);
    }
})();
