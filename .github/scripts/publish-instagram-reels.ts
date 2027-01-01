/**
 * GitHub Actions Script: Publish Due Instagram Reels
 * Reads queued shorts from Redis hash `instagram:reel-queue` (or runs a one-off smoke test with TEST_VIDEO_URL)
 * and publishes via Meta Graph API v27.0 (Unified Login SUAT).
 */

import Redis from 'ioredis';
import {
    INSTAGRAM_PUBLISH_LOCK_KEY,
    INSTAGRAM_REEL_QUEUE_KEY,
    INSTAGRAM_TOKEN_REDIS_KEY,
    INSTAGRAM_USER_ID_REDIS_KEY,
    InstagramReelQueueItem,
    checkPublishingQuota,
    computeNextRetryIso,
    isReelDue,
    publishInstagramReel,
    shouldPruneQueueItem,
} from '../../shared/services/instagram-reels-service';

async function updateShortInstagramFields(
    redis: Redis,
    videoId: string,
    shortIndex: number,
    patch: {
        instagramStatus: 'queued' | 'publishing' | 'published' | 'failed';
        instagramMediaId?: string;
        instagramPermalink?: string;
        instagramPublishedAt?: string;
        instagramError?: string;
    }
): Promise<void> {
    const listKey = `pipeline:shorts:${videoId}`;
    const rawItems = await redis.lrange(listKey, 0, -1);
    const idx = rawItems.findIndex((raw) => {
        try {
            return JSON.parse(raw)?.shortIndex === shortIndex;
        } catch {
            return false;
        }
    });
    if (idx === -1) return;

    const existing = JSON.parse(rawItems[idx]);
    const updated = { ...existing, ...patch };
    if (patch.instagramStatus === 'published') {
        delete updated.instagramError;
    }
    await redis.lset(listKey, idx, JSON.stringify(updated));
    await redis.expire(listKey, 60 * 60 * 24 * 7);
}

async function resolveCredentials(redis: Redis | null): Promise<{ igUserId: string; accessToken: string }> {
    let igUserId = (process.env.IG_USER_ID || '').trim();
    let accessToken = (process.env.IG_ACCESS_TOKEN || '').trim();

    if ((!igUserId || !accessToken) && redis) {
        if (!igUserId) igUserId = ((await redis.get(INSTAGRAM_USER_ID_REDIS_KEY)) || '').trim();
        if (!accessToken) accessToken = ((await redis.get(INSTAGRAM_TOKEN_REDIS_KEY)) || '').trim();
    }

    if (!igUserId || !accessToken) {
        throw new Error('Missing Instagram credentials: set IG_USER_ID and IG_ACCESS_TOKEN (GitHub Secrets or Redis)');
    }
    return { igUserId, accessToken };
}

async function main() {
    const dryRun = process.env.DRY_RUN === 'true';
    const targetShortId = (process.env.SHORT_ID || '').trim();
    const testVideoUrl = (process.env.TEST_VIDEO_URL || '').trim();
    const testCaption = (process.env.TEST_CAPTION || '').trim();
    const shareToFeed = process.env.IG_SHARE_TO_FEED !== 'false';

    const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
    let lockAcquired = false;

    try {
        if (testVideoUrl) {
            const { igUserId, accessToken } = await resolveCredentials(redis);
            console.log(`🧪 Smoke-testing Reel publish for ${testVideoUrl} (dryRun=${dryRun})`);
            if (dryRun) {
                console.log('✅ Dry run succeeded (credentials resolved, skipped Meta API publish).');
                return;
            }
            const res = await publishInstagramReel({
                igUserId,
                accessToken,
                videoUrl: testVideoUrl,
                caption: testCaption,
                shareToFeed,
            });
            console.log('✅ Smoke-test Reel published:', JSON.stringify(res));
            return;
        }

        if (!redis) {
            throw new Error('REDIS_URL is required for queue-based Instagram Reel publishing');
        }

        const lock = await redis.set(INSTAGRAM_PUBLISH_LOCK_KEY, new Date().toISOString(), 'EX', 600, 'NX');
        if (lock !== 'OK') {
            console.log('⏭️ Another Instagram publish run holds the lock; exiting cleanly.');
            return;
        }
        lockAcquired = true;

        const rawMap = await redis.hgetall(INSTAGRAM_REEL_QUEUE_KEY);
        const nowMs = Date.now();
        const dueItems: InstagramReelQueueItem[] = [];
        const toPrune: string[] = [];

        for (const [field, raw] of Object.entries(rawMap)) {
            let item: InstagramReelQueueItem;
            try {
                item = JSON.parse(raw);
            } catch {
                continue;
            }
            if (shouldPruneQueueItem(item, nowMs)) {
                toPrune.push(field);
                continue;
            }
            if (targetShortId) {
                if (item.shortId === targetShortId && item.status !== 'published' && item.status !== 'publishing') {
                    dueItems.push(item);
                }
            } else if (isReelDue(item, nowMs)) {
                dueItems.push(item);
            }
        }

        if (toPrune.length > 0 && !dryRun) {
            await redis.hdel(INSTAGRAM_REEL_QUEUE_KEY, ...toPrune);
            console.log(`🧹 Pruned ${toPrune.length} old published Reel queue item(s).`);
        }

        dueItems.sort((a, b) => {
            const ta = a.scheduledPublishTime ? new Date(a.scheduledPublishTime).getTime() : 0;
            const tb = b.scheduledPublishTime ? new Date(b.scheduledPublishTime).getTime() : 0;
            return ta - tb;
        });

        if (dueItems.length === 0) {
            console.log('ℹ️ No Instagram Reels due for publishing.');
            return;
        }

        console.log(`📋 Found ${dueItems.length} due Instagram Reel(s) (dryRun=${dryRun}).`);
        const { igUserId, accessToken } = await resolveCredentials(redis);

        let remainingQuota: number | null = null;
        if (!dryRun) {
            const quota = await checkPublishingQuota(igUserId, accessToken);
            if (quota) {
                remainingQuota = Math.max(0, quota.quotaTotal - quota.quotaUsage);
                console.log(`📊 Instagram 24h quota: ${quota.quotaUsage}/${quota.quotaTotal} used (${remainingQuota} remaining).`);
                if (remainingQuota === 0) {
                    console.warn('⚠️ Daily Instagram publishing quota exhausted; deferring due Reels.');
                    return;
                }
            }
        }

        let failures = 0;
        for (const item of dueItems) {
            if (remainingQuota !== null && remainingQuota <= 0) {
                console.warn(`⚠️ Quota reached mid-run; deferring ${item.shortId} to next run.`);
                break;
            }

            if (dryRun) {
                console.log(`🧪 [DRY RUN] Would publish ${item.shortId}: ${item.videoUrl}`);
                continue;
            }

            const attemptNum = (Number(item.attempts) || 0) + 1;
            const publishingItem: InstagramReelQueueItem = {
                ...item,
                status: 'publishing',
                attempts: attemptNum,
            };
            await redis.hset(INSTAGRAM_REEL_QUEUE_KEY, item.shortId, JSON.stringify(publishingItem));
            await updateShortInstagramFields(redis, item.videoId, item.shortIndex, {
                instagramStatus: 'publishing',
            }).catch(() => {});

            try {
                console.log(`📤 Publishing ${item.shortId} (attempt ${attemptNum})...`);
                const res = await publishInstagramReel({
                    igUserId,
                    accessToken,
                    videoUrl: item.videoUrl,
                    caption: item.caption,
                    shareToFeed: item.shareToFeed ?? shareToFeed,
                });
                const publishedAt = new Date().toISOString();
                const doneItem: InstagramReelQueueItem = {
                    ...publishingItem,
                    status: 'published',
                    mediaId: res.mediaId,
                    containerId: res.containerId,
                    permalink: res.permalink,
                    publishedAt,
                    lastError: undefined,
                    nextAttemptAt: undefined,
                };
                await redis.hset(INSTAGRAM_REEL_QUEUE_KEY, item.shortId, JSON.stringify(doneItem));
                await updateShortInstagramFields(redis, item.videoId, item.shortIndex, {
                    instagramStatus: 'published',
                    instagramMediaId: res.mediaId,
                    instagramPermalink: res.permalink,
                    instagramPublishedAt: publishedAt,
                }).catch((e) => console.warn(`⚠️ Could not update short metadata for ${item.shortId}:`, e));
                if (remainingQuota !== null) remainingQuota -= 1;
                console.log(`✅ Published ${item.shortId} -> mediaId=${res.mediaId}${res.permalink ? ` (${res.permalink})` : ''}`);
            } catch (err: any) {
                failures += 1;
                const message = err?.message || 'Unknown Instagram publish error';
                const failedItem: InstagramReelQueueItem = {
                    ...publishingItem,
                    status: 'failed',
                    lastError: message,
                    nextAttemptAt: computeNextRetryIso(attemptNum),
                };
                await redis.hset(INSTAGRAM_REEL_QUEUE_KEY, item.shortId, JSON.stringify(failedItem));
                await updateShortInstagramFields(redis, item.videoId, item.shortIndex, {
                    instagramStatus: 'failed',
                    instagramError: message,
                }).catch(() => {});
                console.error(`❌ Failed to publish ${item.shortId}: ${message}`);
            }
        }

        if (failures > 0) {
            process.exitCode = 1;
        }
    } finally {
        if (redis) {
            if (lockAcquired) {
                await redis.del(INSTAGRAM_PUBLISH_LOCK_KEY).catch(() => {});
            }
            await redis.quit().catch(() => {});
        }
    }
}

main().catch((err) => {
    console.error('❌ Instagram Reel publisher fatal error:', err?.message || err);
    process.exit(1);
});
