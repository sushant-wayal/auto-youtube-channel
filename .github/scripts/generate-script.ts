/**
 * GitHub Actions Script: Generate Video Script
 * Called by: generate-script job
 */

import { classifyPipelineError } from '../../shared/progress/error-classifier';
import { validateConfig } from '../../shared/config';
import {
    ContentBucket,
    EvidenceSource,
    VideoFormat,
    classifyQueueBucket,
    compactEvidenceDossier,
    getFormatDefinition,
    parseQueueIdeaItem,
} from '../../shared/services/content-formats';
import {
    FEEDBACK_KEYS,
    buildScriptLessonsText,
    composeCombinedScriptFeedback,
    loadFeedbackPlaybook,
    loadScriptCritiqueEvents,
    recordScriptCritiqueEvent,
} from '../../shared/services/feedback-loop';
import fs from 'fs';
import Redis from 'ioredis';
import {
    closeProgressTracker,
    getProgressTracker,
    setJobStatus,
    setMetadata,
} from './utils/status-updater';

// Fallback video ideas pool (used if Redis queue is empty)
const VIDEO_IDEAS = [
    "The Science Behind Dreams",
    "How Quantum Computing Works",
    "The Future of Artificial Intelligence",
    "Understanding Black Holes",
    "The History of the Internet",
    "Climate Change Solutions",
    "The Human Brain Explained",
    "Space Exploration Milestones",
    "Ancient Civilizations Mystery",
    "The Evolution of Technology",
];

interface VideoScript {
    title: string;
    description: string;
    tags: string[];
    narration: string;
    format?: VideoFormat;
    scenes: Array<{
        id: string;
        narration: string;
        baseDuration: number;
        holdDuration: number;
        actions: any[];
    }>;
    shorts: Array<{
        id: string;
        hook: string;
        hookStyle?: string;
        instagramCaption: string;
        scenes: Array<{
            id: string;
            narration: string;
            baseDuration: number;
            holdDuration: number;
            actions: any[];
        }>;
    }>;
    critiqueSummary?: {
        scores: {
            hook: number;
            clarity: number;
            pacing: number;
            originality: number;
            technicalAccuracy: number;
        };
        weakest: string;
        note: string;
    };
}

async function generateScript(customIdea?: string): Promise<{
    videoId: string;
    script: VideoScript;
    seriesContext?: any;
    format: VideoFormat;
    contentType: ContentBucket;
    curiosityAngle?: string;
    sourceUrls?: string[];
    evidenceDossier?: EvidenceSource[];
    researchKeys?: string[];
}> {
    validateConfig(['website']);
    const sceneRenderMethod =
        process.env.SCENE_RENDER_METHOD?.toLowerCase() === 'code' ? 'code' : 'ai';

    let videoIdea: string;
    let seriesContext: any = undefined;
    let poppedIdeaRaw: string | undefined = undefined;
    let creatorNotes: string | undefined = undefined;
    let retentionFeedback: string | undefined = undefined;
    let requireCreatorNotes = false;
    let format: VideoFormat = 'standalone';
    let contentType: ContentBucket = 'standalone';
    let evidenceDossier: EvidenceSource[] | undefined = undefined;
    let sourceUrls: string[] | undefined = undefined;
    let researchKeys: string[] | undefined = undefined;
    let curiosityAngle: string | undefined = undefined;
    let suggestedAngles: string[] | undefined = undefined;

    if (process.env.REUSE_RUN_ID && process.env.REDIS_URL) {
        const reuseRunId = process.env.REUSE_RUN_ID.trim();
        const redis = new Redis(process.env.REDIS_URL);
        try {
            const meta = await redis.hgetall(`pipeline:run:${reuseRunId}:meta`);
            if (!meta?.videoId || !meta?.scriptData) {
                throw new Error(`REUSE_RUN_ID=${reuseRunId} is missing videoId or scriptData in pipeline:run:${reuseRunId}:meta`);
            }
            const reusedScript = JSON.parse(meta.scriptData) as VideoScript;
            const reusedFormat = (meta.format || reusedScript.format || 'standalone') as VideoFormat;
            const reusedContentType = (meta.contentType === 'series' || meta.contentType === 'format' || meta.contentType === 'standalone'
                ? meta.contentType
                : 'standalone') as ContentBucket;
            const reusedSeriesContext = process.env.REUSE_SERIES_CONTEXT?.trim()
                ? JSON.parse(process.env.REUSE_SERIES_CONTEXT.trim())
                : (meta.seriesContext ? JSON.parse(meta.seriesContext) : undefined);
            const reusedSourceUrls = meta.sourceUrls ? JSON.parse(meta.sourceUrls) as string[] : undefined;
            const reusedDossier = meta.evidenceDossier ? JSON.parse(meta.evidenceDossier) as EvidenceSource[] : undefined;
            const reusedResearchKeys = meta.researchKeys ? JSON.parse(meta.researchKeys) as string[] : undefined;

            await setMetadata({
                videoId: meta.videoId,
                videoTitle: reusedScript.title,
                description: reusedScript.description || '',
                scriptData: meta.scriptData,
                expectedScenes: String(reusedScript.scenes?.length || 0),
                expectedShorts: String(reusedScript.shorts?.length || 0),
                format: reusedFormat,
                contentType: reusedSeriesContext ? 'series' : reusedContentType,
                ...(reusedSeriesContext ? { seriesContext: JSON.stringify(reusedSeriesContext) } : {}),
                ...(reusedSourceUrls?.length ? { sourceUrls: JSON.stringify(reusedSourceUrls) } : {}),
                ...(reusedDossier?.length ? { evidenceDossier: JSON.stringify(reusedDossier) } : {}),
                ...(reusedResearchKeys?.length ? { researchKeys: JSON.stringify(reusedResearchKeys) } : {}),
            });
            await setJobStatus('generateScript', 'success');
            await getProgressTracker()?.updateStage('generateScript', {
                status: 'success',
                measurability: 'opaque',
                verifiedPct: 100,
                completedUnits: 1,
                totalUnits: 1,
                currentPhase: 'complete',
                currentActivity: `Reused script from run ${reuseRunId}: "${reusedScript.title}"`,
                staleAfterMs: 320_000,
            }, { force: true });
            console.error(`♻️ Reused saved script from run ${reuseRunId} (${meta.videoId}): "${reusedScript.title}"`);
            return {
                videoId: meta.videoId,
                script: reusedScript,
                ...(reusedSeriesContext ? { seriesContext: reusedSeriesContext } : {}),
                format: reusedFormat,
                contentType: reusedSeriesContext ? 'series' : reusedContentType,
                ...(reusedSourceUrls?.length ? { sourceUrls: reusedSourceUrls } : {}),
                ...(reusedDossier?.length ? { evidenceDossier: reusedDossier } : {}),
                ...(reusedResearchKeys?.length ? { researchKeys: reusedResearchKeys } : {}),
            };
        } finally {
            await redis.quit();
        }
    }

    if (customIdea) {
        // Use custom idea from workflow input
        videoIdea = customIdea;
        console.error(`💡 Using custom video idea: "${videoIdea}"`);
    } else {
        // Try to get idea from Redis queue (simple LPOP from existing queue)
        try {
            const redis = new Redis(process.env.REDIS_URL!);
            
            const queueKey = 'video:ideas'; // TEST queue - separate from production

            const [ideaRaw, reqNotesRaw, retentionRaw, pastCritiques, playbook] = await Promise.all([
                redis.lpop(queueKey),
                redis.get('settings:require_creator_notes'),
                redis.get(FEEDBACK_KEYS.LEGACY_RETENTION),
                loadScriptCritiqueEvents(redis, 20).catch(() => []),
                loadFeedbackPlaybook(redis).catch(() => null),
            ]);
            requireCreatorNotes = reqNotesRaw === 'true';
            const scriptLessonsText = buildScriptLessonsText(pastCritiques, 650);
            const combinedFeedback = composeCombinedScriptFeedback({
                retentionSummaryText: playbook?.retentionSummaryText || retentionRaw || undefined,
                scriptLessonsText: scriptLessonsText || playbook?.scriptLessonsText,
                viewerCritiques: playbook?.viewerCritiques,
                maxChars: 1500,
            });
            retentionFeedback = combinedFeedback || undefined;
            if (combinedFeedback) {
                console.error(`🧠 [FeedbackLoop] Injecting self-learning script feedback (${combinedFeedback.length} chars).`);
            }
            poppedIdeaRaw = ideaRaw || undefined;

            if (ideaRaw) {
                const parsedIdea = parseQueueIdeaItem(ideaRaw);
                videoIdea = parsedIdea.topic || ideaRaw;
                seriesContext = parsedIdea.seriesContext;
                creatorNotes = parsedIdea.creatorNotes;
                format = parsedIdea.format || 'standalone';
                contentType = classifyQueueBucket(parsedIdea);
                evidenceDossier = parsedIdea.evidenceDossier;
                sourceUrls = parsedIdea.sourceUrls;
                researchKeys = parsedIdea.researchKeys;
                curiosityAngle = parsedIdea.curiosityAngle;
                suggestedAngles = parsedIdea.suggestedAngles;

                if (seriesContext) {
                    console.error(`📥 Series episode from Redis queue: "${videoIdea}" (Series: ${seriesContext.seriesTitle})`);
                } else if (format !== 'standalone') {
                    console.error(`📥 [${format.toUpperCase()}] idea from Redis queue: "${videoIdea}" (${evidenceDossier?.length || 0} sources)`);
                } else {
                    console.error(`📥 Standalone idea from Redis queue: "${videoIdea}" (${evidenceDossier?.length || 0} sources)`);
                }

                if (!creatorNotes) {
                    const noteFromHash = await redis.hget('video:ideas:notes', videoIdea.trim()).catch(() => null);
                    if (noteFromHash && noteFromHash.trim()) creatorNotes = noteFromHash.trim();
                }
            } else {
                // Fallback to random idea from pool
                videoIdea = VIDEO_IDEAS[Math.floor(Math.random() * VIDEO_IDEAS.length)];
                console.error(`🎲 Random video idea (queue empty): "${videoIdea}"`);
            }
            await redis.quit();
        } catch (error) {
            console.warn('⚠️ Redis not available, using random idea:', error);
            videoIdea = VIDEO_IDEAS[Math.floor(Math.random() * VIDEO_IDEAS.length)];
            console.error(`💡 Video idea: "${videoIdea}"`);
        }
    }

    if (!creatorNotes) {
        if (requireCreatorNotes) {
            if (poppedIdeaRaw && !customIdea && process.env.REDIS_URL) {
                try {
                    const rb = new Redis(process.env.REDIS_URL);
                    await rb.lpush('video:ideas', poppedIdeaRaw);
                    await rb.quit();
                } catch {}
            }
            throw new Error(`settings:require_creator_notes is enabled, but "${videoIdea}" has no creator notes.`);
        }
        if (evidenceDossier && evidenceDossier.length > 0) {
            console.error(`📚 Research-grounded run: ${evidenceDossier.length} primary source(s) attached for "${videoIdea}".`);
        } else {
            console.warn(`⚠️ No creator notes or primary sources attached for "${videoIdea}".`);
        }
    }

    try {
        const websiteDomain = process.env.WEBSITE_DOMAIN || 'http://localhost:3000';
        const tracker = getProgressTracker();
        const metricKey = `generateScript:${sceneRenderMethod}`;
        const expectedMs = tracker ? await tracker.getExpectedDurationMs(metricKey, 45_000) : 45_000;

        await setMetadata({ videoTitle: videoIdea });
        await tracker?.updateStage('generateScript', {
            status: 'running',
            measurability: 'opaque',
            verifiedPct: 10,
            activeUnitBasePct: 10,
            activeUnitSpanPct: 88,
            phaseStartedAt: new Date().toISOString(),
            expectedPhaseDurationMs: expectedMs,
            completedUnits: 0,
            totalUnits: 1,
            currentPhase: 'llm_generation',
            currentActivity: `Generating ${sceneRenderMethod}-mode script for "${videoIdea}"...`,
            staleAfterMs: 320_000,
        }, { force: true });

        const genStartMs = Date.now();
        // Step 1: Single-responsibility draft request (full 300s Vercel budget).
        const response = await fetch(`${websiteDomain}/api/generate-script`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mode: 'draft',
                videoIdea,
                sceneRenderMethod,
                seriesContext,
                format,
                ...(creatorNotes ? { creatorNotes } : {}),
                ...(retentionFeedback ? { retentionFeedback } : {}),
                ...(evidenceDossier?.length ? { evidenceDossier } : {}),
                ...(curiosityAngle ? { curiosityAngle } : {}),
                ...(suggestedAngles?.length ? { suggestedAngles } : {}),
            }),
            signal: AbortSignal.timeout(270_000),
        });

        if (!response.ok) {
            const errText = await response.text().catch(() => response.statusText);
            throw new Error(`Script generation failed (${response.status}): ${errText || response.statusText}`);
        }

        const data = await response.json() as { script?: VideoScript; error?: string };

        if (!data.script) {
            throw new Error(data.error || 'Failed to generate script');
        }

        // Step 2: Separate critique-and-rewrite request so each call stays within Vercel's 300s window.
        if (sceneRenderMethod === 'ai' && process.env.DISABLE_SCRIPT_CRITIQUE !== '1') {
            try {
                const draftHookStyles = (data.script.shorts || []).map(s => s.hookStyle).filter(Boolean);
                const critiqueResp = await fetch(`${websiteDomain}/api/generate-script`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        mode: 'critique',
                        videoIdea,
                        sceneRenderMethod,
                        format,
                        draft: data.script,
                        hookStyles: draftHookStyles,
                        ...(evidenceDossier?.length ? { evidenceDossier } : {}),
                    }),
                    signal: AbortSignal.timeout(270_000),
                });
                if (critiqueResp.ok) {
                    const critiqueData = await critiqueResp.json() as { script?: VideoScript };
                    if (critiqueData.script?.scenes?.length) {
                        data.script = critiqueData.script;
                    }
                } else {
                    console.warn(`⚠️ Script critique HTTP ${critiqueResp.status}; keeping initial draft.`);
                }
            } catch (critiqueErr) {
                console.warn('⚠️ Script critique call failed; keeping initial draft:', critiqueErr);
            }
        }

        await tracker?.recordDurationMetric(metricKey, Date.now() - genStartMs);

        const videoId = `video-${Date.now()}`;
        const expectedScenes = data.script.scenes?.length || 0;
        const expectedShorts = data.script.shorts?.length || 0;
        const hookStyles = (data.script.shorts || []).map((s, idx) => ({
            shortId: `${videoId}-short-${idx}`,
            hook: s.hook,
            hookStyle: s.hookStyle || 'unknown',
        }));
        console.error(`✅ Generated ${sceneRenderMethod}-render script: "${data.script.title}" (${expectedScenes} scenes, ${expectedShorts} shorts)`);

        if (process.env.REDIS_URL && (hookStyles.length > 0 || data.script.critiqueSummary)) {
            try {
                const redis = new Redis(process.env.REDIS_URL);
                if (hookStyles.length > 0) {
                    await redis.set(`pipeline:video:${videoId}:hook_styles`, JSON.stringify(hookStyles), 'EX', 60 * 60 * 24 * 30);
                }
                if (data.script.critiqueSummary?.scores) {
                    const totalWords = (data.script.scenes || [])
                        .map(s => (s.narration || '').trim().split(/\s+/).filter(Boolean).length)
                        .reduce((a, b) => a + b, 0);
                    await recordScriptCritiqueEvent(redis, {
                        videoId,
                        format,
                        scores: data.script.critiqueSummary.scores,
                        weakest: data.script.critiqueSummary.weakest || 'unknown',
                        note: data.script.critiqueSummary.note || '',
                        wordCount: totalWords,
                        minWords: getFormatDefinition(format).minWords,
                        ts: Date.now(),
                    });
                    console.error(`🧠 [FeedbackLoop] Logged script critique (weakest=${data.script.critiqueSummary.weakest}, words=${totalWords}/${getFormatDefinition(format).minWords}).`);
                }
                await redis.quit();
            } catch (err) {
                console.warn('⚠️ Failed to store Shorts hook styles / script critique in Redis (non-fatal):', err);
            }
        }

        const compactDossier = compactEvidenceDossier(evidenceDossier);
        await setMetadata({
            videoId,
            videoTitle: data.script.title,
            description: data.script.description || '',
            scriptData: JSON.stringify(data.script),
            expectedScenes: String(expectedScenes),
            expectedShorts: String(expectedShorts),
            format,
            contentType,
            ...(seriesContext ? { seriesContext: JSON.stringify(seriesContext) } : {}),
            ...(sourceUrls?.length ? { sourceUrls: JSON.stringify(sourceUrls) } : {}),
            ...(compactDossier?.length ? { evidenceDossier: JSON.stringify(compactDossier) } : {}),
            ...(researchKeys?.length ? { researchKeys: JSON.stringify(researchKeys) } : {}),
        });
        await setJobStatus('generateScript', 'success');
        await tracker?.updateStage('generateScript', {
            status: 'success',
            measurability: 'opaque',
            verifiedPct: 100,
            completedUnits: 1,
            totalUnits: 1,
            currentPhase: 'complete',
            currentActivity: `Generated [${format}] "${data.script.title}" (${expectedScenes} scenes, ${expectedShorts} shorts)`,
            staleAfterMs: 320_000,
        }, { force: true });

        return {
            videoId,
            script: data.script,
            seriesContext,
            format,
            contentType,
            ...(curiosityAngle ? { curiosityAngle } : {}),
            ...(sourceUrls?.length ? { sourceUrls } : {}),
            ...(compactDossier?.length ? { evidenceDossier: compactDossier } : {}),
            ...(researchKeys?.length ? { researchKeys } : {}),
        };
    } catch (error) {
        if (poppedIdeaRaw && !customIdea) {
            console.error(`🔄 Script generation failed. Rolling back idea to Redis queue...`);
            try {
                const redis = new Redis(process.env.REDIS_URL!);
                await redis.lpush('video:ideas', poppedIdeaRaw);
                await redis.quit();
                console.error(`✅ Rollback successful.`);
            } catch (rbError) {
                console.error(`❌ Rollback failed:`, rbError);
            }
        }
        throw error;
    }
}

// Main execution
(async () => {
    const tracker = getProgressTracker();
    const stopHeartbeat = tracker?.startStageHeartbeat('generateScript');
    try {
        await setJobStatus('generateScript', 'running');
        await tracker?.updateStage('generateScript', {
            status: 'running',
            measurability: 'opaque',
            verifiedPct: 5,
            activeUnitBasePct: 5,
            activeUnitSpanPct: 4.5,
            phaseStartedAt: new Date().toISOString(),
            expectedPhaseDurationMs: 5_000,
            completedUnits: 0,
            totalUnits: 1,
            currentPhase: 'select_idea',
            currentActivity: 'Selecting topic from queue...',
            staleAfterMs: 320_000,
        }, { force: true });

        const customIdea = process.argv[2]; // Optional custom idea from workflow input
        const result = await generateScript(customIdea);

        // Output as JSON string for GitHub Actions
        console.log(JSON.stringify(result));
        stopHeartbeat?.();
        await closeProgressTracker();
        process.exit(0);
    } catch (error) {
        stopHeartbeat?.();
        await setJobStatus('generateScript', 'failure').catch(() => {});
        if (tracker) {
            await tracker.updateStage('generateScript', {
                status: 'failure',
                measurability: 'opaque',
                verifiedPct: 0,
                completedUnits: 0,
                totalUnits: 1,
                currentActivity: 'Script generation failed',
                error: classifyPipelineError(error, tracker.attempt),
            }, { force: true }).catch(() => {});
        }
        await closeProgressTracker();
        console.error('❌ Script generation failed:', error);
        process.exit(1);
    }
})();
