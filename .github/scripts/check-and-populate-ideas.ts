/**
 * GitHub Actions Script: Check Redis Queue and Populate Balanced, Research-Grounded Ideas
 * Called by: populate-ideas job
 *
 * Balances 3 buckets across the queue and recent publish history:
 * - standalone: deep-dive / showdown / myth-style standalone ideas (research-enriched when found)
 * - series: next pending episode from SeriesManager
 * - format: one of 4 research-gated shows (postmortem, origin_story, field_notes, viewer_mailbag)
 *
 * Guarantees:
 * - No format is ever forced without real, fetched, uncooled research material.
 * - Research sources enforce a 14-day cooldown (no repeating the same research in 2 weeks).
 * - If series or format slots cannot be filled legitimately, they gracefully fall back to standalone.
 */

import Redis from 'ioredis';
import { runIdeaSelector } from '../../workers/idea-selector/src/index';
import { YouTubeDataService } from '../../workers/idea-selector/src/lib/youtube-data-service';
import { buildRetentionFeedbackSummary } from '../../workers/idea-selector/src/lib/retention-feedback';
import { fetchTrendingSignals, TrendingSignals } from '../../workers/idea-selector/src/lib/trend-detector';
import {
    BUCKET_HISTORY_LIST_KEY,
    findGroundingSourcesForQuery,
    findNextEligibleFormatIdea,
    loadBlockedResearchKeys,
    markResearchUsed,
} from '../../workers/idea-selector/src/lib/research-grounder';
import {
    CONTENT_BUCKETS,
    ContentBucket,
    QueueIdeaItem,
    SPECIAL_FORMATS,
    SpecialFormat,
    canonicalizeResearchKey,
    classifyQueueBucket,
    isSpecialFormat,
    parseQueueIdeaItem,
    pickNextBalancedBucket,
} from '../../shared/services/content-formats';
import { SeriesManager } from '../../shared/services/series-manager';
import {
    FeedbackPlaybook,
    buildScriptLessonsText,
    buildVisualLessonsText,
    composeCombinedScriptFeedback,
    computeTrends,
    loadSceneFeedbackEvents,
    loadScriptCritiqueEvents,
    loadVideoFeedbackMetaMap,
    sanitizeViewerCritique,
    saveFeedbackPlaybook,
} from '../../shared/services/feedback-loop';
import { classifyPipelineError } from '../../shared/progress/error-classifier';
import {
    closeProgressTracker,
    getProgressTracker,
    pushArrayItem,
    setJobStatus,
} from './utils/status-updater';

const QUEUE_KEY = 'video:ideas';
const TARGET_QUEUE_SIZE = parseInt(process.env.TARGET_QUEUE_SIZE || '6', 10);
const MAX_SERIES_IN_QUEUE = parseInt(process.env.MAX_SERIES_IN_QUEUE || '2', 10);
const MAX_FORMAT_IN_QUEUE = parseInt(process.env.MAX_FORMAT_IN_QUEUE || '2', 10);

interface BucketHistoryEntry {
    bucket: ContentBucket;
    format?: string;
    ts: number;
}

function parseBucketHistory(raw: string[]): BucketHistoryEntry[] {
    const out: BucketHistoryEntry[] = [];
    for (const entry of raw) {
        try {
            const p = JSON.parse(entry);
            if (p && (p.bucket === 'standalone' || p.bucket === 'series' || p.bucket === 'format')) {
                out.push({ bucket: p.bucket, format: p.format, ts: Number(p.ts) || 0 });
            }
        } catch {}
    }
    return out;
}

function buildFormatOrder(history: BucketHistoryEntry[], queuedItems: QueueIdeaItem[]): SpecialFormat[] {
    const queuedFormats = new Set<string>(
        queuedItems.map(i => i.format).filter((f): f is SpecialFormat => isSpecialFormat(f))
    );
    const lastUsedTs = new Map<SpecialFormat, number>();
    for (const f of SPECIAL_FORMATS) lastUsedTs.set(f, 0);
    for (const h of history) {
        if (isSpecialFormat(h.format)) {
            lastUsedTs.set(h.format, Math.max(lastUsedTs.get(h.format) || 0, h.ts));
        }
    }
    return [...SPECIAL_FORMATS].sort((a, b) => {
        // Avoid duplicating a format already sitting in the queue when others are available.
        const aQueued = queuedFormats.has(a) ? 1 : 0;
        const bQueued = queuedFormats.has(b) ? 1 : 0;
        if (aQueued !== bQueued) return aQueued - bQueued;
        return (lastUsedTs.get(a) || 0) - (lastUsedTs.get(b) || 0);
    });
}

function recordKeysIntoLocalSet(item: QueueIdeaItem, blockedKeys: Set<string>): string[] {
    const keys = [
        ...(item.researchKeys || []),
        ...(item.sourceUrls || []),
        ...(item.evidenceDossier || []).map(s => s.url),
    ].map(canonicalizeResearchKey).filter(Boolean);
    for (const k of keys) blockedKeys.add(k);
    return Array.from(new Set(keys));
}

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
    let currentActivity = 'Checking ideas queue, research cooldowns & auditing series...';
    const stopHeartbeat = tracker?.startStageHeartbeat('populateIdeas', () => currentActivity);

    try {
        const [storedGenre, storedGenrePrompt] = await Promise.all([
            redis.get('settings:channel_genre'),
            redis.get('settings:channel_genre_prompt'),
        ]);
        const activeGenre = storedGenre || process.env.CHANNEL_GENRE || 'tech';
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

        // 1b. Refresh self-learning feedback playbook + gather historical titles for dedupe (non-fatal)
        let historicalTitles: string[] = [];
        let feedbackContext = '';
        try {
            let retentionSummaryText = '';
            let retentionSummary: ReturnType<typeof buildRetentionFeedbackSummary> | null = null;
            if (process.env.YT_REFRESH_TOKEN && process.env.YT_CLIENT_ID && process.env.YT_CLIENT_SECRET) {
                const yt = new YouTubeDataService();
                const recent = await yt.fetchRecentVideos(120, 300);
                historicalTitles = recent.filter(v => !v.isShort).map(v => v.title);
                const stats = await yt.fetchVideoAnalytics(recent.slice(0, 30), 60);
                const eligibleStats = stats.filter(st => st.views >= 50);
                const metaMap = await loadVideoFeedbackMetaMap(redis, eligibleStats.map(s => s.videoId)).catch(() => ({}));
                const inputs = [];
                for (const s of eligibleStats.slice(0, 14)) {
                    const meta = metaMap[s.videoId];
                    const curve = s.isShort ? [] : await yt.fetchRetentionCurve(s.videoId, 60);
                    inputs.push({
                        videoId: s.videoId,
                        title: s.title,
                        views: s.views,
                        isShort: s.isShort,
                        averageViewPercentage: s.averageViewPercentage,
                        curve,
                        hookStyle: meta?.hookStyle,
                        format: meta?.format,
                        curiosityAngle: meta?.curiosityAngle,
                        sceneTitles: meta?.sceneTitles,
                        sceneDurations: meta?.sceneDurations,
                        introOffsetSec: meta?.introDurationSec,
                        weakestCritique: meta?.weakestCritique,
                    });
                }
                // Preserve skipped low-view count by passing placeholders below threshold.
                const lowViewSkipped = stats.filter(st => st.views < 50).map(s => ({
                    videoId: s.videoId,
                    title: s.title,
                    views: s.views,
                    isShort: s.isShort,
                    averageViewPercentage: s.averageViewPercentage,
                    curve: [],
                }));
                retentionSummary = buildRetentionFeedbackSummary([...inputs, ...lowViewSkipped], 50);
                retentionSummaryText = retentionSummary.text;
            }

            const [sceneEvents, scriptCritiques, rawComments] = await Promise.all([
                loadSceneFeedbackEvents(redis, 120).catch(() => []),
                loadScriptCritiqueEvents(redis, 30).catch(() => []),
                redis.lrange('comments:reply_history', 0, 29).catch(() => [] as string[]),
            ]);

            const viewerCritiques: string[] = [];
            for (const raw of rawComments) {
                try {
                    const entry = JSON.parse(raw);
                    if (entry?.category === 'critique' && typeof entry.commentText === 'string') {
                        const cleaned = sanitizeViewerCritique(entry.commentText);
                        if (cleaned) viewerCritiques.push(cleaned);
                    }
                } catch {}
                if (viewerCritiques.length >= 2) break;
            }

            const visualLessonsText = buildVisualLessonsText(sceneEvents, 650);
            const scriptLessonsText = buildScriptLessonsText(scriptCritiques, 650);
            const trends = computeTrends(sceneEvents, scriptCritiques);

            const playbook: FeedbackPlaybook = {
                updatedAt: new Date().toISOString(),
                retentionSummaryText,
                worstDropZone: retentionSummary?.worstDropZone,
                worstScenePattern: retentionSummary?.worstScenePattern,
                bestHookStyle: retentionSummary?.bestHookStyle,
                worstHookStyle: retentionSummary?.worstHookStyle,
                hookStyleStats: retentionSummary?.hookStyleStats,
                bestFormat: retentionSummary?.bestFormat,
                worstFormat: retentionSummary?.worstFormat,
                formatStats: retentionSummary?.formatStats,
                bestAngle: retentionSummary?.bestAngle,
                worstAngle: retentionSummary?.worstAngle,
                angleStats: retentionSummary?.angleStats,
                scriptLessonsText,
                visualLessonsText,
                viewerCritiques,
                trends,
            };
            await saveFeedbackPlaybook(redis, playbook);
            feedbackContext = composeCombinedScriptFeedback({
                retentionSummaryText,
                scriptLessonsText,
                viewerCritiques,
                maxChars: 900,
            });
            console.error(
                `🧠 [FeedbackLoop] Playbook updated: analyzed=${retentionSummary?.analyzedCount || 0} videos ` +
                `(skipped ${retentionSummary?.skippedLowViewsCount || 0} low-view), ` +
                `scenes=${trends.sceneSamples} (recent score=${trends.sceneAvgScoreRecent ?? 'n/a'} vs earlier=${trends.sceneAvgScoreEarlier ?? 'n/a'}, fixRate=${trends.sceneNeedsFixRateRecent ?? 'n/a'}), ` +
                `scripts=${trends.scriptSamples} (recent=${trends.scriptAvgScoreRecent ?? 'n/a'} vs earlier=${trends.scriptAvgScoreEarlier ?? 'n/a'}), ` +
                `viewerCritiques=${viewerCritiques.length}.`
            );
        } catch (retErr) {
            console.warn('⚠️ Feedback playbook refresh skipped (non-fatal):', retErr);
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

        // 3. Inspect queue, recent publish balance, and 14-day research cooldowns
        const [existingRaw, historyRaw] = await Promise.all([
            redis.lrange(QUEUE_KEY, 0, -1),
            redis.lrange(BUCKET_HISTORY_LIST_KEY, -9, -1).catch(() => [] as string[]),
        ]);
        const queuedItems = existingRaw.map(parseQueueIdeaItem);
        const publishHistory = parseBucketHistory(historyRaw);
        const blockedKeys = await loadBlockedResearchKeys(redis, queuedItems);

        const queueCounts: Record<ContentBucket, number> = { standalone: 0, series: 0, format: 0 };
        const rollingCounts: Record<ContentBucket, number> = { standalone: 0, series: 0, format: 0 };
        for (const h of publishHistory.slice(-6)) {
            rollingCounts[h.bucket]++;
        }
        queuedItems.forEach((item, i) => {
            const bucket = classifyQueueBucket(item);
            queueCounts[bucket]++;
            rollingCounts[bucket]++;
            console.error(`   ${i + 1}. [${bucket.toUpperCase()}${item.format && item.format !== 'standalone' ? `:${item.format}` : ''}] ${item.topic}`);
        });

        console.error(
            `⚖️ Initial Queue (${queuedItems.length}/${TARGET_QUEUE_SIZE}): ` +
            `standalone=${queueCounts.standalone}, series=${queueCounts.series} (max ${MAX_SERIES_IN_QUEUE}), ` +
            `format=${queueCounts.format} (max ${MAX_FORMAT_IN_QUEUE}) | ` +
            `rolling=${JSON.stringify(rollingCounts)} | cooldownKeys=${blockedKeys.size}`
        );

        const slotsNeeded = Math.max(0, TARGET_QUEUE_SIZE - queuedItems.length);
        let trendingSignals: TrendingSignals | undefined;
        let fetchedTrends = false;
        const exhaustedBuckets = new Set<ContentBucket>();
        let lastBucket: ContentBucket | null = queuedItems.length > 0 ? classifyQueueBucket(queuedItems[queuedItems.length - 1]) : null;
        const expectedSlotMs = tracker
            ? await tracker.getExpectedDurationMs('populateIdeas:slot', 35_000)
            : 35_000;

        // 4. Fill remaining slots by picking whichever eligible bucket is lowest in rolling balance
        while (queuedItems.length < TARGET_QUEUE_SIZE) {
            const eligible: ContentBucket[] = CONTENT_BUCKETS.filter(b => {
                if (exhaustedBuckets.has(b)) return false;
                if (b === 'series' && queueCounts.series >= MAX_SERIES_IN_QUEUE) return false;
                if (b === 'format' && queueCounts.format >= MAX_FORMAT_IN_QUEUE) return false;
                // Keep standalone soft-capped at 2 unless series/format cannot fill remaining slots.
                if (b === 'standalone' && queueCounts.standalone >= Math.max(2, TARGET_QUEUE_SIZE - MAX_SERIES_IN_QUEUE - MAX_FORMAT_IN_QUEUE)) {
                    const otherAvailable =
                        (!exhaustedBuckets.has('series') && queueCounts.series < MAX_SERIES_IN_QUEUE) ||
                        (!exhaustedBuckets.has('format') && queueCounts.format < MAX_FORMAT_IN_QUEUE);
                    return !otherAvailable;
                }
                return true;
            });

            const bucket = pickNextBalancedBucket(rollingCounts, eligible, lastBucket);
            if (!bucket) break;

            const basePct = slotsNeeded > 0 ? 20 + (addedTopics.length / slotsNeeded) * 75 : 20;
            const spanPct = slotsNeeded > 0 ? 75 / slotsNeeded : 75;
            const slotBegin = Date.now();
            currentActivity = `Filling slot ${queuedItems.length + 1}/${TARGET_QUEUE_SIZE} (${bucket})...`;
            await tracker?.updateStage('populateIdeas', {
                status: 'running',
                measurability: 'partial',
                verifiedPct: Math.min(95, basePct),
                activeUnitBasePct: Math.min(95, basePct),
                activeUnitSpanPct: spanPct,
                phaseStartedAt: new Date().toISOString(),
                expectedPhaseDurationMs: expectedSlotMs,
                completedUnits: addedTopics.length,
                totalUnits: Math.max(1, slotsNeeded),
                currentPhase: `select_${bucket}`,
                currentActivity,
                staleAfterMs: 120_000,
            }, { force: true });

            if (bucket === 'series') {
                try {
                    const scheduled = await seriesManager.scheduleNextEpisode();
                    if (scheduled && typeof scheduled === 'object' && scheduled.topic) {
                        // Enrich the just-pushed series episode with real sources (non-fatal)
                        const rawTail = await redis.lindex(QUEUE_KEY, -1);
                        const parsedTail = rawTail ? parseQueueIdeaItem(rawTail) : null;
                        const matchesTail = Boolean(parsedTail && parsedTail.topic === scheduled.topic);
                        const enrichedItem: QueueIdeaItem = matchesTail && parsedTail
                            ? parsedTail
                            : { topic: scheduled.topic, isSeries: true, contentType: 'series' };
                        enrichedItem.contentType = 'series';
                        enrichedItem.format = 'standalone';
                        try {
                            const research = await findGroundingSourcesForQuery(scheduled.topic, blockedKeys, 2);
                            if (research.sources.length > 0) {
                                enrichedItem.sourceUrls = research.sourceUrls;
                                enrichedItem.evidenceDossier = research.sources;
                                enrichedItem.researchKeys = research.keys;
                                const usedKeys = recordKeysIntoLocalSet(enrichedItem, blockedKeys);
                                await markResearchUsed(redis, usedKeys);
                            }
                            if (matchesTail) {
                                await redis.lset(QUEUE_KEY, -1, JSON.stringify(enrichedItem));
                            }
                        } catch (enrichErr) {
                            console.warn('⚠️ Series research enrichment skipped:', enrichErr);
                        }
                        queuedItems.push(enrichedItem);
                        queueCounts.series++;
                        rollingCounts.series++;
                        lastBucket = 'series';
                        addedTopics.push(scheduled.topic);
                        await pushArrayItem('ideasAdded', `[SERIES] ${scheduled.topic}`);
                        console.error(`✅ Scheduled series episode: "${scheduled.topic}"`);
                    } else {
                        console.error('ℹ️ No active series episode available; marking series exhausted for this run.');
                        exhaustedBuckets.add('series');
                    }
                } catch (seriesErr) {
                    console.error(`⚠️ Error scheduling series episode:`, seriesErr);
                    exhaustedBuckets.add('series');
                }
                continue;
            }

            if (bucket === 'format') {
                if (!fetchedTrends) {
                    fetchedTrends = true;
                    trendingSignals = await fetchTrendingSignals().catch(() => undefined);
                }
                const formatOrder = buildFormatOrder(publishHistory, queuedItems);
                console.error(`🎬 Searching research-backed format slot (order: ${formatOrder.join(' → ')})...`);
                const formatIdea = await findNextEligibleFormatIdea({
                    formatOrder,
                    signals: trendingSignals,
                    blockedKeys,
                    historicalTitles,
                    genre: activeGenre,
                });
                if (!formatIdea) {
                    console.error('ℹ️ No format has sufficient uncooled research right now; never forcing — falling back to standalone.');
                    exhaustedBuckets.add('format');
                    continue;
                }

                const usedKeys = recordKeysIntoLocalSet(formatIdea, blockedKeys);
                await markResearchUsed(redis, usedKeys);
                await redis.rpush(QUEUE_KEY, JSON.stringify(formatIdea));
                publishHistory.push({ bucket: 'format', format: formatIdea.format, ts: Date.now() });
                queuedItems.push(formatIdea);
                queueCounts.format++;
                rollingCounts.format++;
                lastBucket = 'format';
                const label = `[${(formatIdea.format || 'format').toUpperCase()}] ${formatIdea.topic}`;
                addedTopics.push(label);
                await pushArrayItem('ideasAdded', label);
                await tracker?.recordDurationMetric('populateIdeas:slot', Date.now() - slotBegin);
                console.error(`✅ Added format item to Redis queue: ${label}`);
                continue;
            }

            // bucket === 'standalone'
            const cleanQueueTopics = queuedItems.map(i => i.topic).filter(Boolean);
            const result = await runIdeaSelector({ existingQueueIdeas: cleanQueueTopics, feedbackContext });
            if (!result.success || !result.selectedTopic) {
                console.error('⚠️ Idea selector did not return a valid topic, stopping replenishment');
                exhaustedBuckets.add('standalone');
                break;
            }
            if (result.trendingSignals && !trendingSignals) {
                trendingSignals = result.trendingSignals;
                fetchedTrends = true;
            }

            const selected = result.selectedTopic;
            const standaloneItem: QueueIdeaItem = {
                topic: selected.topic,
                contentType: 'standalone',
                format: 'standalone',
                curiosityAngle: selected.curiosityAngle,
                suggestedAngles: selected.suggestedAngles,
                reasoning: selected.reasoning,
            };
            // Attach real uncooled primary sources when available so standalone videos also carry research depth.
            try {
                const research = await findGroundingSourcesForQuery(selected.topic, blockedKeys, 2);
                if (research.sources.length > 0) {
                    standaloneItem.sourceUrls = research.sourceUrls;
                    standaloneItem.evidenceDossier = research.sources;
                    standaloneItem.researchKeys = research.keys;
                    const usedKeys = recordKeysIntoLocalSet(standaloneItem, blockedKeys);
                    await markResearchUsed(redis, usedKeys);
                    console.error(`📚 Grounded standalone topic with ${research.sources.length} real source(s).`);
                }
            } catch (enrichErr) {
                console.warn('⚠️ Standalone research enrichment skipped:', enrichErr);
            }

            await redis.rpush(QUEUE_KEY, JSON.stringify(standaloneItem));
            queuedItems.push(standaloneItem);
            queueCounts.standalone++;
            rollingCounts.standalone++;
            lastBucket = 'standalone';
            addedTopics.push(standaloneItem.topic);
            await pushArrayItem('ideasAdded', standaloneItem.topic);
            await tracker?.recordDurationMetric('populateIdeas:slot', Date.now() - slotBegin);
            console.error(`✅ Added standalone topic to Redis queue: "${standaloneItem.topic}"`);
        }

        console.error(
            `\n✅ Finished balanced population. Final Queue (${queuedItems.length}): ` +
            `standalone=${queueCounts.standalone}, series=${queueCounts.series}, format=${queueCounts.format}. ` +
            `Added: ${addedTopics.length}`
        );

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
                ? `Added ${addedTopics.length} item(s) (standalone=${queueCounts.standalone}, series=${queueCounts.series}, format=${queueCounts.format})`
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

checkQueueAndPopulate()
    .then(() => {
        console.error('✅ Check and populate completed');
        process.exit(0);
    })
    .catch((error) => {
        console.error('❌ Fatal error:', error);
        process.exit(1);
    });
