import { NextRequest, NextResponse } from 'next/server';
import { isSpecialFormat } from '@/lib/pipeline/content-formats';
import Redis from 'ioredis';
import { deduplicateShorts, resolveShortsState } from '@/lib/shorts-status';
import {
    computePipelineProgress,
    RawShortProgressRecord,
    RawStageProgressRecord,
    StageId,
} from '@/lib/pipeline-progress';
import { sendTerminalLiveUpdate } from '@/lib/pipeline-progress/live-notifier';

// Never cache this route — dashboard and mobile app need fresh data on every poll
export const dynamic = 'force-dynamic';

const PIPELINE_STATUS_KEY = 'pipeline:latest-status';
const PUSH_TOKEN_KEY = 'push:token';
const LONG_FORM_TIME_KEY = 'longform:publish-time';
const EXPO_PUSH_API = 'https://exp.host/--/api/v2/push/send';

const WEBHOOK_SECRET = process.env.PIPELINE_WEBHOOK_SECRET;

let sharedRedis: Redis | null = null;
let sharedRedisUrl: string | null = null;

const RUNNING_CACHE_TTL_MS = 5_000;
const IDLE_CACHE_TTL_MS = 30_000;
// shortcut: per-instance cache (not shared across cold/parallel serverless instances); move to CDN/edge cache if multi-viewer traffic grows
const statusResponseCache = new Map<string, { body: unknown; expiresAt: number }>();

function getRedisClient() {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) throw new Error('REDIS_URL not configured');
    if (!sharedRedis || sharedRedisUrl !== redisUrl || sharedRedis.status === 'end') {
        sharedRedis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
        sharedRedis.on?.('error', (err) => {
            console.error('[pipeline-status] Redis error:', err?.message || err);
        });
        sharedRedisUrl = redisUrl;
    }
    return sharedRedis;
}

async function sendPushNotification(
    pushToken: string,
    overallStatus: 'success' | 'failure',
    videoId: string,
    videoTitle: string,
    scheduledTime: string | null,
    youtubeId?: string,
    errorSummary?: string | null
) {
    const isSuccess = overallStatus === 'success';
    const title = isSuccess
        ? '✅ SUCCESS • Video Ready & Scheduled'
        : '🚨 PIPELINE ALERT • Generation Halted';

    const subtitle = isSuccess
        ? 'Broadcast Queued • YouTube Premiere'
        : 'Action Required • Inspect Telemetry';

    let body: string;
    if (!isSuccess) {
        body = errorSummary
            ? `⚠️ Generation halted: ${errorSummary}. Video: "${videoTitle}". Tap to inspect.`
            : `⚠️ Pipeline execution failed for "${videoTitle}". Tap to inspect telemetry & rerun.`;
    } else if (scheduledTime) {
        body = `🎬 "${videoTitle}" is ready • Goes live at ${scheduledTime} IST on YouTube`;
    } else {
        body = `🎬 "${videoTitle}" is rendered & queued for YouTube premiere`;
    }

    const message = {
        to: pushToken,
        sound: 'default',
        title,
        body,
        subtitle,
        data: {
            screen: 'Pipeline',
            targetScreen: 'Pipeline',
            videoId,
            youtubeId: youtubeId ?? null,
            status: overallStatus,
            videoTitle,
        },
        channelId: isSuccess ? 'pipeline-success' : 'pipeline-alerts',
        priority: 'high',
    };

    const resp = await fetch(EXPO_PUSH_API, {
        method: 'POST',
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(message),
    });

    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Expo push API returned ${resp.status}: ${text}`);
    }

    const result = await resp.json();
    console.log('[pipeline-status] Push notification result:', JSON.stringify(result));
    return result;
}

function safeJsonParse<T>(raw: string | undefined | null): T | null {
    if (!raw) return null;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

function orderedHashUrls(urlMap: Record<string, string>): string[] {
    return Object.entries(urlMap)
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([, url]) => url)
        .filter(Boolean);
}

/** Preserve sparse scene-index slots so audio URLs always align with sceneNarrations[idx]. */
function indexedHashUrls(urlMap: Record<string, string>): string[] {
    const entries = Object.entries(urlMap)
        .map(([k, url]) => [Number(k), url] as const)
        .filter(([idx, url]) => Number.isInteger(idx) && idx >= 0 && Boolean(url));
    if (entries.length === 0) return [];
    const maxIdx = Math.max(...entries.map(([idx]) => idx));
    const out = Array<string>(maxIdx + 1).fill('');
    for (const [idx, url] of entries) out[idx] = url;
    return out;
}

// POST /api/pipeline-status  — called by GitHub Actions pipeline-summary job
export async function POST(req: NextRequest) {
    const authHeader = req.headers.get('authorization');
    if (!WEBHOOK_SECRET || authHeader !== `Bearer ${WEBHOOK_SECRET}`) {
        return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    let redis: Redis | null = null;
    try {
        const body = await req.json();
        const {
            overallStatus,
            videoId,
            videoTitle,
            youtubeId,
            videoUrl,
            thumbnailUrl,
            description,
            scriptData,
            runId,
            attempt,
            jobs,
        }: {
            overallStatus: 'success' | 'failure';
            videoId: string;
            videoTitle?: string;
            youtubeId?: string;
            videoUrl?: string;
            thumbnailUrl?: string;
            description?: string;
            scriptData?: any;
            runId?: string | number;
            attempt?: number;
            jobs?: Record<string, string>;
        } = body;

        if (!overallStatus) {
            return NextResponse.json({ ok: false, error: 'Missing required overallStatus' }, { status: 400 });
        }

        redis = getRedisClient();
        const runIdStr = runId ? String(runId) : '';
        const activeRunId = await redis.get('pipeline:active_run_id');
        const isCurrentActiveRun = !activeRunId || !runIdStr || activeRunId === runIdStr;

        const runMetaMap = runIdStr ? await redis.hgetall(`pipeline:run:${runIdStr}:meta`) : {};

        let effectiveVideoId = (videoId && videoId.trim()) || '';
        if (!effectiveVideoId) {
            const savedVideoId = runMetaMap.videoId || (await redis.hget('pipeline:status:metadata', 'videoId'));
            if (savedVideoId && savedVideoId !== 'generating...' && savedVideoId !== 'pending...') {
                effectiveVideoId = savedVideoId;
            } else if (runIdStr) {
                effectiveVideoId = `run-${runIdStr}`;
            } else {
                effectiveVideoId = `run-${Date.now()}`;
            }
        }

        let effectiveVideoTitle = (videoTitle && videoTitle.trim()) || '';
        if (!effectiveVideoTitle) {
            const savedTitle = runMetaMap.videoTitle || (await redis.hget('pipeline:status:metadata', 'videoTitle'));
            if (savedTitle && savedTitle !== 'Daily Video Pipeline') {
                effectiveVideoTitle = savedTitle;
            } else if (runIdStr) {
                effectiveVideoTitle = `Pipeline Run #${runIdStr}`;
            } else {
                effectiveVideoTitle = effectiveVideoId;
            }
        }

        let resolvedErrorSummary = body.errorSummary || null;
        if (!resolvedErrorSummary && overallStatus === 'failure' && jobs) {
            const failedJob = Object.entries(jobs).find(([_, st]) => st === 'failure');
            if (failedJob) {
                const jobLabels: Record<string, string> = {
                    populateIdeas: 'Populate Ideas',
                    generateScript: 'Script Generation',
                    renderScenes: 'Scene Rendering',
                    generateVoiceover: 'Voiceover Synthesis',
                    assembleLongForm: 'Video Assembly',
                    generateThumbnail: 'Thumbnail Generation',
                    uploadYoutube: 'YouTube Upload',
                    shortsProcessing: 'Shorts Processing',
                    linkShorts: 'Link Shorts',
                };
                resolvedErrorSummary = `${jobLabels[failedJob[0]] || failedJob[0]} failed`;
            }
        }

        const nowIso = new Date().toISOString();
        const metaFields: Record<string, string> = {
            videoId: effectiveVideoId,
            videoTitle: effectiveVideoTitle,
            overallStatus,
            ranAt: runMetaMap.ranAt || nowIso,
            updatedAt: nowIso,
            completedAt: nowIso,
        };
        if (youtubeId) metaFields.youtubeId = youtubeId;
        if (videoUrl) metaFields.videoUrl = videoUrl;
        if (thumbnailUrl) metaFields.thumbnailUrl = thumbnailUrl;
        if (description) metaFields.description = description;
        if (runIdStr) metaFields.runId = runIdStr;
        if (attempt) metaFields.attempt = String(attempt);
        if (scriptData) metaFields.scriptData = typeof scriptData === 'string' ? scriptData : JSON.stringify(scriptData);
        if (resolvedErrorSummary) metaFields.errorSummary = resolvedErrorSummary;

        // Always persist run-scoped metadata and reconcile terminal stage statuses
        if (runIdStr) {
            await redis.hset(`pipeline:run:${runIdStr}:meta`, metaFields);
            await redis.expire(`pipeline:run:${runIdStr}:meta`, 60 * 60 * 24 * 7);

            if (jobs) {
                const existingStages = await redis.hgetall(`pipeline:run:${runIdStr}:stages`);
                for (const [jobName, jobStatus] of Object.entries(jobs)) {
                    if (!jobStatus) continue;
                    const existing = safeJsonParse<RawStageProgressRecord>(existingStages[jobName]);
                    const mappedStatus =
                        jobStatus === 'success' ? 'success' :
                            jobStatus === 'failure' ? 'failure' :
                                jobStatus === 'skipped' ? 'skipped' :
                                    jobStatus === 'cancelled' ? 'cancelled' : null;
                    if (!mappedStatus) continue;
                    if (!existing || existing.status === 'running' || existing.status === 'retrying' || existing.status === 'pending') {
                        const reconciled: RawStageProgressRecord = {
                            stageId: jobName as StageId,
                            runId: runIdStr,
                            attempt: attempt || existing?.attempt || 1,
                            seq: Math.max(Date.now(), (existing?.seq ?? 0) + 1),
                            status: mappedStatus,
                            measurability: existing?.measurability ?? 'partial',
                            verifiedPct: mappedStatus === 'success' ? 100 : (existing?.verifiedPct ?? 0),
                            completedUnits: mappedStatus === 'success' ? Math.max(1, existing?.totalUnits ?? 1) : (existing?.completedUnits ?? 0),
                            totalUnits: Math.max(1, existing?.totalUnits ?? 1),
                            currentPhase: mappedStatus,
                            currentActivity:
                                mappedStatus === 'success'
                                    ? existing?.currentActivity || 'Completed'
                                    : mappedStatus === 'cancelled'
                                        ? 'Workflow job cancelled'
                                        : mappedStatus === 'skipped'
                                            ? 'Skipped'
                                            : existing?.error?.message || existing?.currentActivity || 'Job failed',
                            heartbeatAt: nowIso,
                            staleAfterMs: existing?.staleAfterMs ?? 90_000,
                            startedAt: existing?.startedAt,
                            completedAt: nowIso,
                            updatedAt: nowIso,
                            units: existing?.units,
                            substeps: existing?.substeps,
                            provider: existing?.provider,
                            fallbackUsed: existing?.fallbackUsed,
                            restoredFromCheckpointCount: existing?.restoredFromCheckpointCount,
                            error: existing?.error || (mappedStatus === 'failure' ? {
                                message: resolvedErrorSummary || `${jobName} failed`,
                                retryable: false,
                                attempt: attempt || 1,
                            } : undefined),
                        };
                        await redis.hset(`pipeline:run:${runIdStr}:stages`, jobName, JSON.stringify(reconciled));
                    }
                }
                await redis.expire(`pipeline:run:${runIdStr}:stages`, 60 * 60 * 24 * 7);
            }
        }

        // Only update legacy global keys if this webhook belongs to the active run
        if (isCurrentActiveRun) {
            await redis.set('pipeline:status:overall', overallStatus, 'EX', 60 * 60 * 24 * 7);
            await redis.hset('pipeline:status:metadata', metaFields);
            await redis.expire('pipeline:status:metadata', 60 * 60 * 24 * 7);

            if (jobs) {
                for (const [jobName, jobStatus] of Object.entries(jobs)) {
                    if (jobStatus) {
                        await redis.hset('pipeline:status:jobs', jobName, jobStatus);
                    }
                }
                await redis.expire('pipeline:status:jobs', 60 * 60 * 24 * 7);
            }
        }

        // Upsert to historical runs list by runId (prevents duplicate entries on reruns)
        try {
            const historyEntry = {
                videoId: effectiveVideoId,
                videoTitle: effectiveVideoTitle,
                overallStatus,
                youtubeId: youtubeId || null,
                videoUrl: videoUrl || null,
                thumbnailUrl: thumbnailUrl || null,
                ranAt: metaFields.ranAt,
                completedAt: nowIso,
                runId: runIdStr || null,
                jobs: jobs || {},
                errorSummary: resolvedErrorSummary,
            };
            const existingHist = await redis.lrange('pipeline:history', 0, 49);
            const filtered = runIdStr
                ? existingHist.filter(raw => {
                    const parsed = safeJsonParse<{ runId?: string | number }>(raw);
                    return String(parsed?.runId || '') !== runIdStr;
                })
                : existingHist;
            await redis.del('pipeline:history');
            await redis.rpush('pipeline:history', JSON.stringify(historyEntry), ...filtered.slice(0, 49));
        } catch (histErr: any) {
            console.error('[pipeline-status] Failed to archive run to history:', histErr.message);
        }

        if (isCurrentActiveRun) {
            const pushToken = await redis.get(PUSH_TOKEN_KEY);
            if (pushToken) {
                // Dismiss any active Android Live Update progress notification (0 extra Redis reads/writes)
                try {
                    await sendTerminalLiveUpdate(pushToken, {
                        runId: runIdStr || effectiveVideoId,
                        attempt: attempt || 1,
                        status: overallStatus,
                        videoId: effectiveVideoId,
                        videoTitle: effectiveVideoTitle,
                    });
                } catch (liveErr: any) {
                    console.error('[pipeline-status] Live update dismiss error:', liveErr.message);
                }
                try {
                    const scheduledTime = await redis.get(LONG_FORM_TIME_KEY);
                    await sendPushNotification(pushToken, overallStatus, effectiveVideoId, effectiveVideoTitle, scheduledTime, youtubeId, resolvedErrorSummary);
                } catch (pushErr: any) {
                    console.error('[pipeline-status] Push notification error:', pushErr.message);
                }
            }
        }

        statusResponseCache.clear();
        return NextResponse.json({ ok: true });
    } catch (err: any) {
        console.error('[pipeline-status] Error:', err);
        return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
    }
}

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

// GET /api/pipeline-status  — polled by the dashboard and mobile app (optional ?runId=...)
export async function GET(req?: NextRequest) {
    try {
        let requestedRunId: string | null = null;
        if (req?.url) {
            try {
                requestedRunId = new URL(req.url).searchParams.get('runId');
            } catch {
                requestedRunId = null;
            }
        }

        const cacheKey = requestedRunId || '__active__';
        const cached = statusResponseCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return NextResponse.json(cached.body, { headers: NO_STORE_HEADERS });
        }

        const redis = getRedisClient();

        const [overall, activeRunId] = await Promise.all([
            redis.get('pipeline:status:overall'),
            redis.get('pipeline:active_run_id'),
        ]);

        const targetRunId = requestedRunId || activeRunId;
        const runMeta = targetRunId ? await redis.hgetall(`pipeline:run:${targetRunId}:meta`) : {};
        const hasRunMeta = Boolean(runMeta && Object.keys(runMeta).length > 0);

        if (!overall && !hasRunMeta) {
            const raw = await redis.get(PIPELINE_STATUS_KEY);
            if (!raw) {
                const body = { ok: true, status: null };
                statusResponseCache.set(cacheKey, { body, expiresAt: Date.now() + IDLE_CACHE_TTL_MS });
                return NextResponse.json(body, { headers: NO_STORE_HEADERS });
            }
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.shorts) && Array.isArray(parsed.shortCaptions)) {
                parsed.shorts = parsed.shorts.map((s: any, idx: number) => ({
                    ...s,
                    caption: s.caption || parsed.shortCaptions[s.shortIndex ?? idx] || '',
                }));
            }
            const body = { ok: true, status: parsed };
            const ttl = parsed?.overallStatus === 'running' ? RUNNING_CACHE_TTL_MS : IDLE_CACHE_TTL_MS;
            statusResponseCache.set(cacheKey, { body, expiresAt: Date.now() + ttl });
            return NextResponse.json(body, { headers: NO_STORE_HEADERS });
        }

        const [
            legacyMetadata,
            jobs,
            rawSceneUrls,
            rawVoiceoverUrls,
            runStagesRaw,
            runShortsRaw,
            runSceneUrlsMap,
            runVoUrlsMap,
        ] = await Promise.all([
            redis.hgetall('pipeline:status:metadata'),
            redis.hgetall('pipeline:status:jobs'),
            redis.lrange('pipeline:status:sceneUrls', 0, -1),
            redis.lrange('pipeline:status:voiceoverUrls', 0, -1),
            targetRunId ? redis.hgetall(`pipeline:run:${targetRunId}:stages`) : Promise.resolve({} as Record<string, string>),
            targetRunId ? redis.hgetall(`pipeline:run:${targetRunId}:shorts`) : Promise.resolve({} as Record<string, string>),
            targetRunId ? redis.hgetall(`pipeline:run:${targetRunId}:scene_urls`) : Promise.resolve({} as Record<string, string>),
            targetRunId ? redis.hgetall(`pipeline:run:${targetRunId}:voiceover_urls`) : Promise.resolve({} as Record<string, string>),
        ]);

        // Merge run-scoped metadata on top of legacy metadata only when legacy belongs to the same run (or no run metadata exists)
        const legacyBelongsToTargetRun =
            !hasRunMeta || !legacyMetadata?.runId || String(legacyMetadata.runId) === String(targetRunId);
        const metadata: Record<string, string> = {
            ...(legacyBelongsToTargetRun && legacyMetadata ? legacyMetadata : {}),
            ...(hasRunMeta ? runMeta : {}),
        };
        const effectiveRunId = targetRunId || metadata.runId || 'latest';
        const effectiveAttempt = parseInt(metadata.attempt || '1', 10) || 1;
        const effectiveOverallRaw = runMeta.overallStatus || overall || 'running';

        // Parse run-scoped stage progress records
        const stageRecords: Partial<Record<StageId, RawStageProgressRecord>> = {};
        for (const [k, raw] of Object.entries(runStagesRaw || {})) {
            const parsed = safeJsonParse<RawStageProgressRecord>(raw);
            if (parsed) stageRecords[k as StageId] = parsed;
        }

        // Resolve scene & voiceover URLs (prefer run-scoped ordered hashes)
        let sceneUrls = orderedHashUrls(runSceneUrlsMap || {});
        if (sceneUrls.length === 0) {
            sceneUrls = rawSceneUrls || [];
            if (metadata.videoId && sceneUrls.length > 0) {
                const matchingScenes = sceneUrls.filter(u => u.includes(metadata.videoId));
                if (matchingScenes.length > 0) {
                    sceneUrls = matchingScenes;
                } else if (jobs.renderScenes === 'running' || jobs.renderScenes === 'pending') {
                    sceneUrls = [];
                    redis.del('pipeline:status:sceneUrls').catch(() => {});
                }
            }
        }

        let voiceoverUrls = indexedHashUrls(runVoUrlsMap || {});
        if (voiceoverUrls.length === 0) {
            voiceoverUrls = rawVoiceoverUrls || [];
            if (metadata.videoId && voiceoverUrls.length > 0) {
                const matchingVo = voiceoverUrls.filter(u => u.includes(metadata.videoId));
                if (matchingVo.length > 0) {
                    voiceoverUrls = matchingVo;
                } else if (jobs.generateVoiceover === 'running' || jobs.generateVoiceover === 'pending') {
                    voiceoverUrls = [];
                    redis.del('pipeline:status:voiceoverUrls').catch(() => {});
                }
            }
        }

        const ideasAdded = await redis.lrange('pipeline:status:ideasAdded', 0, -1);
        const queuedIdeasRaw = await redis.lrange('video:ideas', 0, -1);
        const queuedIdeas = queuedIdeasRaw.map(raw => {
            try {
                const parsed = JSON.parse(raw);
                const isSeries = !!(parsed.isSeries || parsed.seriesContext);
                const format = isSpecialFormat(parsed.format) ? parsed.format : 'standalone';
                const contentType = parsed.contentType === 'series' || parsed.contentType === 'format' || parsed.contentType === 'standalone'
                    ? parsed.contentType
                    : isSeries
                        ? 'series'
                        : format !== 'standalone'
                            ? 'format'
                            : 'standalone';
                const sourceCount = Array.isArray(parsed.evidenceDossier) && parsed.evidenceDossier.length > 0
                    ? parsed.evidenceDossier.length
                    : Array.isArray(parsed.sourceUrls)
                        ? parsed.sourceUrls.length
                        : 0;
                return {
                    topic: parsed.topic || parsed.idea || raw,
                    isSeries,
                    format,
                    contentType,
                    sourceCount,
                    seriesTitle: parsed.seriesContext?.seriesTitle || null,
                    learningObjective: parsed.seriesContext?.learningObjective || parsed.reasoning || null,
                };
            } catch {
                return {
                    topic: raw,
                    isSeries: false,
                    format: 'standalone',
                    contentType: 'standalone',
                    sourceCount: 0,
                    seriesTitle: null,
                    learningObjective: null,
                };
            }
        });

        // Parse shorts from run-scoped hash + legacy list
        const shortsRaw = metadata.videoId ? await redis.lrange(`pipeline:shorts:${metadata.videoId}`, 0, -1) : [];
        const legacyShorts = shortsRaw.map(s => safeJsonParse<any>(s)).filter(Boolean);
        const runShorts = Object.values(runShortsRaw || {})
            .map(s => safeJsonParse<RawShortProgressRecord>(s))
            .filter((s): s is RawShortProgressRecord => Boolean(s));

        // Merge run-scoped progress into legacy shorts so both telemetry & final fields are present
        const combinedShortsInput: any[] = [...legacyShorts, ...runShorts];
        const { shorts, shortsByIndex } = deduplicateShorts(combinedShortsInput);
        const runShortsByIndex = new Map<number, RawShortProgressRecord>();
        for (const rs of runShorts) {
            runShortsByIndex.set(rs.shortIndex, rs);
        }

        let parsedScriptData: any = null;
        let sceneNarrations: string[] = [];
        let shortHooks: string[] = [];
        let shortCaptions: string[] = [];

        if (metadata.scriptData) {
            try {
                parsedScriptData = typeof metadata.scriptData === 'string'
                    ? JSON.parse(metadata.scriptData)
                    : metadata.scriptData;
                const scenesArr = parsedScriptData?.script?.scenes || parsedScriptData?.scenes;
                const shortsArr = parsedScriptData?.script?.shorts || parsedScriptData?.shorts;
                if (scenesArr) {
                    sceneNarrations = scenesArr.map((s: any) => s.narration || '');
                }
                if (shortsArr) {
                    shortHooks = shortsArr.map((s: any) => s.hook || '');
                    shortCaptions = shortsArr.map((s: any) => s.instagramCaption || s.caption || '');
                }
            } catch (e) {
                console.error('[pipeline-status] Error parsing scriptData:', e);
            }
        }

        const expectedScenesCount =
            parseInt(metadata.expectedScenes || '0', 10) ||
            sceneNarrations.length ||
            0;
        const expectedShortsCount =
            parseInt(metadata.expectedShorts || '0', 10) ||
            shortHooks.length ||
            (parsedScriptData?.script?.shorts || parsedScriptData?.shorts)?.length ||
            0;

        const {
            computedShortsProcessing,
            shouldPersistJobStatus,
            enhancedShorts,
        } = resolveShortsState({
            rawJobStatus: stageRecords.shortsProcessing?.status ?? jobs.shortsProcessing ?? null,
            overallStatus: effectiveOverallRaw,
            generateScriptStatus: stageRecords.generateScript?.status ?? jobs.generateScript ?? null,
            hasScriptData: Boolean(metadata.scriptData),
            ranAt: metadata.ranAt ?? null,
            videoId: metadata.videoId ?? null,
            shorts,
            shortsByIndex,
            expectedShortsCount,
            shortHooks,
            shortCaptions,
            parsedScriptData,
        });

        if (shouldPersistJobStatus && computedShortsProcessing) {
            redis.hset('pipeline:status:jobs', 'shortsProcessing', computedShortsProcessing).catch(() => {});
        }

        // Merge rich run-scoped short telemetry back onto enhancedShorts
        const mergedEnhancedShorts = enhancedShorts.map(s => {
            const idx = s.shortIndex ?? 0;
            const rich = runShortsByIndex.get(idx);
            if (!rich) return s;
            return {
                ...s,
                ...rich,
                shortIndex: idx,
                hook: s.hook || rich.hook,
                caption: s.caption || rich.caption,
                youtubeId: s.youtubeId || rich.youtubeId || '',
                videoUrl: s.videoUrl || rich.videoUrl || '',
                status: (s.youtubeId || s.videoUrl) && rich.status !== 'failure' ? 'success' : (rich.status || s.status),
            };
        });

        const effectiveJobs = {
            ...jobs,
            shortsProcessing: computedShortsProcessing ?? jobs.shortsProcessing,
        };
        const isAnyJobRunning =
            Object.values(effectiveJobs).some(j => j === 'running') ||
            Object.values(stageRecords).some(s => s && (s.status === 'running' || s.status === 'retrying')) ||
            mergedEnhancedShorts.some(s => s.status === 'running' || s.status === 'retrying');

        let computedOverall = effectiveOverallRaw;
        if (isAnyJobRunning) {
            computedOverall = 'running';
        }

        const progress = computePipelineProgress({
            runId: effectiveRunId,
            attempt: effectiveAttempt,
            videoId: metadata.videoId || effectiveRunId,
            videoTitle: metadata.videoTitle || metadata.videoId || 'Pipeline Run',
            overallStatusRaw: computedOverall,
            ranAt: metadata.ranAt || null,
            sceneRenderMethod: metadata.sceneRenderMethod || null,
            voiceoverProvider: metadata.voiceoverProvider || null,
            expectedScenes: expectedScenesCount,
            expectedShorts: expectedShortsCount,
            stageRecords,
            legacyJobs: effectiveJobs,
            sceneUrls,
            voiceoverUrls,
            completedUnitIndices: {
                renderScenes: Object.keys(runSceneUrlsMap || {}).map(Number).filter(Number.isFinite),
                generateVoiceover: Object.keys(runVoUrlsMap || {}).map(Number).filter(Number.isFinite),
            },
            shorts: mergedEnhancedShorts as RawShortProgressRecord[],
        });

        // Align top-level overallStatus with DAG result: running wins whenever any stage/short is still active
        if (progress.overallStatus === 'running') {
            computedOverall = 'running';
        } else if (progress.overallStatus === 'failure') {
            computedOverall = 'failure';
        }

        const [thumbnailVariationsRaw, abTestRaw] = await Promise.all([
            redis.get('pipeline:status:thumbnail_variations'),
            redis.get('pipeline:thumbnail:ab_test'),
        ]);

        let thumbnailVariations: string[] = [];
        if (thumbnailVariationsRaw) {
            try {
                const parsed = JSON.parse(thumbnailVariationsRaw);
                if (Array.isArray(parsed)) thumbnailVariations = parsed;
            } catch {}
        }
        if (thumbnailVariations.length === 0 && metadata.thumbnailVariations) {
            try {
                const parsed = JSON.parse(metadata.thumbnailVariations);
                if (Array.isArray(parsed)) thumbnailVariations = parsed;
            } catch {}
        }
        if (thumbnailVariations.length === 0 && metadata.thumbnailUrl) {
            thumbnailVariations = [metadata.thumbnailUrl];
        }

        let abTesting: any = null;
        if (abTestRaw) {
            try { abTesting = JSON.parse(abTestRaw); } catch {}
        }

        const activeThumb = metadata.selectedThumbnailUrl || metadata.thumbnailUrl || null;

        const status = {
            overallStatus: computedOverall,
            ranAt: metadata.ranAt || new Date().toISOString(),
            runId: metadata.runId || effectiveRunId || null,
            attempt: effectiveAttempt,
            videoId: metadata.videoId,
            videoTitle: metadata.videoTitle || metadata.videoId,
            youtubeId: metadata.youtubeId || null,
            videoUrl: metadata.videoUrl || null,
            thumbnailUrl: activeThumb,
            selectedThumbnailUrl: activeThumb,
            thumbnailVariations,
            abTesting,
            description: metadata.description || null,
            sceneUrls: sceneUrls || [],
            voiceoverUrls: voiceoverUrls || [],
            sceneNarrations,
            shortHooks,
            shortCaptions,
            ideasAdded: ideasAdded || [],
            queuedIdeas: queuedIdeas || [],
            scriptData: parsedScriptData,
            shorts: mergedEnhancedShorts,
            errorSummary: metadata.errorSummary || null,
            jobs: {
                populateIdeas: jobs.populateIdeas ?? null,
                generateScript: jobs.generateScript ?? null,
                renderScenes: jobs.renderScenes ?? null,
                generateVoiceover: jobs.generateVoiceover ?? null,
                assembleLongForm: jobs.assembleLongForm ?? null,
                generateThumbnail: jobs.generateThumbnail ?? null,
                uploadYoutube: jobs.uploadYoutube ?? null,
                shortsProcessing: computedShortsProcessing ?? jobs.shortsProcessing ?? null,
            },
            progress,
        };

        const body = { ok: true, status };
        const ttl = computedOverall === 'running' ? RUNNING_CACHE_TTL_MS : IDLE_CACHE_TTL_MS;
        statusResponseCache.set(cacheKey, { body, expiresAt: Date.now() + ttl });
        return NextResponse.json(body, { headers: NO_STORE_HEADERS });
    } catch (err: any) {
        console.error('[pipeline-status] Error:', err);
        return NextResponse.json({ ok: false, error: err.message }, { status: 500, headers: NO_STORE_HEADERS });
    }
}
