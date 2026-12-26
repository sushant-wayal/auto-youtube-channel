/**
 * GitHub Actions Script: Check Redis Queue and Run Idea Selector if Empty
 * Called by: populate-ideas job
 * 
 * This script:
 * 1. Checks if Redis ideas queue is empty
 * 2. If empty, runs the idea-selector worker to generate a new idea
 * 3. Adds the generated idea to the Redis queue
 */

import Redis from 'ioredis';
import { runIdeaSelector } from '../../workers/idea-selector/src/index';
import { YouTubeDataService } from '../../workers/idea-selector/src/lib/youtube-data-service';
import { buildRetentionFeedbackSummary } from '../../workers/idea-selector/src/lib/retention-feedback';
import { SeriesManager } from '../../shared/services/series-manager';
import { classifyPipelineError } from '../../shared/progress/error-classifier';
import {
    closeProgressTracker,
    getProgressTracker,
    pushArrayItem,
    setJobStatus,
} from './utils/status-updater';

const QUEUE_KEY = 'video:ideas';
const TARGET_QUEUE_SIZE = parseInt(process.env.TARGET_QUEUE_SIZE || '6', 10); // Target ideas in queue (max 6 unless manually added)
const MAX_SERIES_IN_QUEUE = parseInt(process.env.MAX_SERIES_IN_QUEUE || '2', 10); // At most 2 series episodes out of 6 (ensuring at least 4 standalone ideas)

async function checkQueueAndPopulate(): Promise<void> {
    const redisUrl = process.env.REDIS_URL;

    if (!redisUrl) {
        console.error('❌ Error: REDIS_URL not configured');
        process.exit(1);
    }

    const redis = new Redis(redisUrl);
    const seriesManager = new SeriesManager();
    const tracker = getProgressTracker();
    const stageStartMs = Date.now();
    let currentActivity = 'Checking ideas queue & auditing series...';
    const stopHeartbeat = tracker?.startStageHeartbeat('populateIdeas', () => currentActivity);

    try {
        const [storedGenre, storedGenrePrompt] = await Promise.all([
            redis.get('settings:channel_genre'),
            redis.get('settings:channel_genre_prompt')
        ]);
        if (storedGenre) {
            process.env.CHANNEL_GENRE = storedGenre;
            console.error(`🎨 Active Channel Genre from Redis: ${storedGenre}`);
        }
        if (storedGenrePrompt) {
            process.env.CHANNEL_GENRE_PROMPT = storedGenrePrompt;
        }

        await setJobStatus('populateIdeas', 'running');
        await tracker?.updateStage('populateIdeas', {
            status: 'running',
            measurability: 'partial',
            verifiedPct: 5,
            activeUnitBasePct: 5,
            activeUnitSpanPct: 9,
            phaseStartedAt: new Date().toISOString(),
            expectedPhaseDurationMs: 8_000,
            completedUnits: 0,
            totalUnits: 1,
            currentPhase: 'audit',
            currentActivity,
            staleAfterMs: 120_000,
        }, { force: true });

        const addedTopics: string[] = [];

        // 1. Audit series performance (shelves poor performers early, protects channel quality)
        try {
            console.error(`📊 Running series performance audit...`);
            await seriesManager.auditSeriesPerformance();
        } catch (auditErr) {
            console.error(`⚠️ Series performance audit non-critical error:`, auditErr);
        }

        // 1b. Refresh retention feedback summary from YouTube Analytics (non-fatal, ignores low-view videos)
        if (process.env.YT_REFRESH_TOKEN && process.env.YT_CLIENT_ID && process.env.YT_CLIENT_SECRET) {
            try {
                const yt = new YouTubeDataService();
                const recent = await yt.fetchRecentVideos(30, 60);
                const stats = await yt.fetchVideoAnalytics(recent, 60);
                const inputs = [];
                for (const s of stats.filter(st => st.views >= 50).slice(0, 10)) {
                    const curve = await yt.fetchRetentionCurve(s.videoId, 60);
                    inputs.push({
                        videoId: s.videoId,
                        title: s.title,
                        views: s.views,
                        isShort: s.isShort,
                        averageViewPercentage: s.averageViewPercentage,
                        curve,
                    });
                }
                const summary = buildRetentionFeedbackSummary(inputs, 50);
                if (summary.text) {
                    await redis.set('analytics:retention_feedback_summary', summary.text, 'EX', 60 * 60 * 24 * 7);
                    console.error(`📈 Updated retention feedback summary (${summary.analyzedCount} videos, skipped ${summary.skippedLowViewsCount} low-view).`);
                }
            } catch (retErr) {
                console.warn('⚠️ Retention feedback refresh skipped (non-fatal):', retErr);
            }
        }

        // 2. Evaluate if a new series should be auto-initiated by AI Strategist (strictly throttled)
        try {
            currentActivity = 'Evaluating series auto-initiation...';
            await tracker?.updateStage('populateIdeas', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: 15,
                activeUnitBasePct: 15,
                activeUnitSpanPct: 4.5,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: 15_000,
                completedUnits: 0,
                totalUnits: 1,
                currentPhase: 'series_strategist',
                currentActivity,
                staleAfterMs: 120_000,
            }, { force: true });
            console.error(`🧠 Checking series strategist auto-initiation...`);
            await seriesManager.autoInitiateSeriesIfNeeded();
        } catch (stratErr) {
            console.error(`⚠️ Series strategist check failed:`, stratErr);
        }

        // 3. Inspect current queue balance (Series vs Standalone)
        let existingIdeas = await redis.lrange(QUEUE_KEY, 0, -1);
        let currentSize = existingIdeas.length;
        const slotsNeeded = Math.max(0, TARGET_QUEUE_SIZE - currentSize);
        console.error(`📊 Initial ideas queue size: ${currentSize} (target: ${TARGET_QUEUE_SIZE})`);

        let currentSeriesCount = 0;
        existingIdeas.forEach((idea, i) => {
            let isSeries = false;
            let label = idea;
            try {
                const parsed = JSON.parse(idea);
                if (parsed.isSeries || parsed.seriesContext) isSeries = true;
                if (parsed.topic) label = parsed.topic;
            } catch {}
            if (isSeries) currentSeriesCount++;
            console.error(`   ${i + 1}. [${isSeries ? 'SERIES' : 'STANDALONE'}] ${label}`);
        });

        const currentStandaloneCount = currentSize - currentSeriesCount;
        console.error(`⚖️ Queue Composition: ${currentSeriesCount} Series, ${currentStandaloneCount} Standalone (Max Series in queue: ${MAX_SERIES_IN_QUEUE})`);

        // 4. Schedule next series episodes ONLY IF currentSeriesCount < MAX_SERIES_IN_QUEUE
        if (currentSeriesCount < MAX_SERIES_IN_QUEUE && currentSize < TARGET_QUEUE_SIZE) {
            const slotsToFill = Math.min(MAX_SERIES_IN_QUEUE - currentSeriesCount, TARGET_QUEUE_SIZE - currentSize);
            console.error(`📚 Scheduling up to ${slotsToFill} series episode(s) to maintain healthy queue balance...`);
            while (currentSeriesCount < MAX_SERIES_IN_QUEUE && currentSize < TARGET_QUEUE_SIZE) {
                try {
                    const basePct = slotsNeeded > 0 ? 20 + (addedTopics.length / slotsNeeded) * 75 : 20;
                    const spanPct = slotsNeeded > 0 ? 75 / slotsNeeded : 75;
                    currentActivity = `Scheduling series episode (${addedTopics.length + 1}/${slotsNeeded})...`;
                    await tracker?.updateStage('populateIdeas', {
                        status: 'running',
                        measurability: 'partial',
                        verifiedPct: Math.min(95, basePct),
                        activeUnitBasePct: Math.min(95, basePct),
                        activeUnitSpanPct: Math.max(0, Math.min(spanPct, 95 - basePct)),
                        phaseStartedAt: new Date().toISOString(),
                        expectedPhaseDurationMs: 20_000,
                        completedUnits: addedTopics.length,
                        totalUnits: Math.max(1, slotsNeeded),
                        currentPhase: 'schedule_series',
                        currentActivity,
                        staleAfterMs: 120_000,
                    }, { force: true });
                    const scheduledSeries = await seriesManager.scheduleNextEpisode();
                    if (scheduledSeries && typeof scheduledSeries === 'object' && scheduledSeries.topic) {
                        console.error(`✅ Scheduled series episode: "${scheduledSeries.topic}" (Series: ${scheduledSeries.seriesTitle || 'Active'})`);
                        addedTopics.push(scheduledSeries.topic);
                        await pushArrayItem('ideasAdded', scheduledSeries.topic);
                        currentSeriesCount++;
                        currentSize++;
                        const pct = slotsNeeded > 0 ? 20 + (addedTopics.length / slotsNeeded) * 75 : 95;
                        await tracker?.updateStage('populateIdeas', {
                            status: 'running',
                            measurability: 'partial',
                            verifiedPct: Math.min(95, pct),
                            completedUnits: addedTopics.length,
                            totalUnits: Math.max(1, slotsNeeded),
                            currentPhase: 'schedule_series',
                            currentActivity: `Added series episode ${addedTopics.length}/${slotsNeeded}`,
                            staleAfterMs: 120_000,
                        }, { force: true });
                    } else {
                        break;
                    }
                } catch (seriesErr) {
                    console.error(`⚠️ Error scheduling series episode:`, seriesErr);
                    break;
                }
            }
        } else {
            console.error(`✅ Series quota satisfied (${currentSeriesCount}/${MAX_SERIES_IN_QUEUE}). Reserving all remaining slots for standalone ideas.`);
        }

        console.error(`📊 Queue size after series scheduling: ${currentSize}`);

        // Refresh existing queue ideas to avoid duplicates during standalone generation
        existingIdeas = await redis.lrange(QUEUE_KEY, 0, -1);
        const cleanQueueTopics = existingIdeas.map(item => {
            try {
                const parsed = JSON.parse(item);
                if (parsed.topic) return parsed.topic;
            } catch {}
            return item;
        });

        const expectedSlotMs = tracker
            ? await tracker.getExpectedDurationMs('populateIdeas:slot', 35_000)
            : 35_000;

        // 5. Fill ALL remaining slots with standalone topics using idea-selector
        while (currentSize < TARGET_QUEUE_SIZE) {
            const slotStartIso = new Date().toISOString();
            const basePct = slotsNeeded > 0 ? 20 + (addedTopics.length / slotsNeeded) * 75 : 20;
            const spanPct = slotsNeeded > 0 ? 75 / slotsNeeded : 75;
            currentActivity = `Selecting standalone topic (${currentSize + 1}/${TARGET_QUEUE_SIZE})...`;
            await tracker?.updateStage('populateIdeas', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: Math.min(95, basePct),
                activeUnitBasePct: Math.min(95, basePct),
                activeUnitSpanPct: spanPct,
                phaseStartedAt: slotStartIso,
                expectedPhaseDurationMs: expectedSlotMs,
                completedUnits: addedTopics.length,
                totalUnits: Math.max(1, slotsNeeded),
                currentPhase: 'select_standalone',
                currentActivity,
                staleAfterMs: 120_000,
            }, { force: true });

            console.error(`\n🚀 Populating standalone idea (${currentSize + 1}/${TARGET_QUEUE_SIZE} queue slots)...`);
            const slotBegin = Date.now();
            const result = await runIdeaSelector({
                existingQueueIdeas: cleanQueueTopics,
            });

            if (!result.success || !result.selectedTopic) {
                console.error('⚠️ Idea selector did not return a valid topic, stopping standalone replenishment');
                break;
            }

            await tracker?.recordDurationMetric('populateIdeas:slot', Date.now() - slotBegin);

            const topic = result.selectedTopic.topic;
            console.error(`📝 Selected standalone topic: "${topic}"`);
            console.error(`📊 Performance score: ${result.selectedTopic.estimatedPerformance.score}/100`);

            // Add the topic to Redis queue
            await redis.rpush(QUEUE_KEY, topic);
            addedTopics.push(topic);
            cleanQueueTopics.push(topic);
            await pushArrayItem('ideasAdded', topic);
            console.error(`✅ Added standalone topic to Redis queue (${QUEUE_KEY})`);

            // Refresh existing ideas list so next iteration avoids duplicating this topic
            existingIdeas = await redis.lrange(QUEUE_KEY, 0, -1);
            currentSize = existingIdeas.length;

            const donePct = slotsNeeded > 0 ? 20 + (addedTopics.length / slotsNeeded) * 75 : 95;
            await tracker?.updateStage('populateIdeas', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: Math.min(95, donePct),
                completedUnits: addedTopics.length,
                totalUnits: Math.max(1, slotsNeeded),
                currentPhase: 'select_standalone',
                currentActivity: `Added topic ${addedTopics.length}/${Math.max(1, slotsNeeded)}: ${topic}`,
                staleAfterMs: 120_000,
            }, { force: true });
        }

        console.error(`\n✅ Finished idea population. Final queue size: ${currentSize}. New ideas added this run: ${addedTopics.length}`);

        // Output added topics for GitHub Actions pipeline-summary
        console.log(`ideas_added=${JSON.stringify(addedTopics)}`);

        await tracker?.recordDurationMetric('populateIdeas', Date.now() - stageStartMs);
        await setJobStatus('populateIdeas', 'success');
        await tracker?.updateStage('populateIdeas', {
            status: 'success',
            measurability: 'partial',
            verifiedPct: 100,
            completedUnits: addedTopics.length > 0 ? addedTopics.length : 1,
            totalUnits: addedTopics.length > 0 ? addedTopics.length : 1,
            currentPhase: 'complete',
            currentActivity: addedTopics.length > 0
                ? `Added ${addedTopics.length} topic(s) to queue`
                : 'Queue already full (0 added)',
            staleAfterMs: 120_000,
        }, { force: true });

        await redis.quit();
        await seriesManager.close();
        console.error(`✅ Ideas queue check & populate completed successfully`);

    } catch (error) {
        await redis.quit().catch(() => {});
        await seriesManager.close().catch(() => {});
        await setJobStatus('populateIdeas', 'failure').catch(() => {});
        if (tracker) {
            await tracker.updateStage('populateIdeas', {
                status: 'failure',
                measurability: 'partial',
                verifiedPct: 0,
                completedUnits: 0,
                totalUnits: 1,
                currentActivity: 'Idea queue population failed',
                error: classifyPipelineError(error, tracker.attempt),
            }, { force: true }).catch(() => {});
        }
        console.error('❌ Error in check-and-populate-ideas:', error);
        throw error;
    } finally {
        stopHeartbeat?.();
        await closeProgressTracker();
    }
}

// Run the script
checkQueueAndPopulate()
    .then(() => {
        console.error('✅ Check and populate completed');
        process.exit(0);
    })
    .catch((error) => {
        console.error('❌ Fatal error:', error);
        process.exit(1);
    });
