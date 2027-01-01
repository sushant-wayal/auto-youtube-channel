/**
 * Shared Instagram Reels Publishing Service (Meta Graph API v27.0 / Unified Login)
 * Uses native fetch against graph.facebook.com with a Business Integration System User Access Token.
 */

export const GRAPH_API_VERSION = 'v27.0';
export const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
export const INSTAGRAM_REEL_QUEUE_KEY = 'instagram:reel-queue';
export const INSTAGRAM_TOKEN_REDIS_KEY = 'instagram:access_token';
export const INSTAGRAM_USER_ID_REDIS_KEY = 'instagram:user_id';
export const INSTAGRAM_PUBLISH_LOCK_KEY = 'instagram:publish:lock';
export const MAX_REEL_ATTEMPTS = 3;
export const MAX_CAPTION_LENGTH = 2200;
export const MAX_HASHTAGS = 5;
const TRANSIENT_SUBCODES = new Set([2207052, 2207076]);
const PRUNE_PUBLISHED_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

export type InstagramQueueStatus = 'pending' | 'publishing' | 'published' | 'failed';

export interface InstagramReelQueueItem {
    shortId: string;
    videoId: string;
    shortIndex: number;
    videoUrl: string;
    caption: string;
    scheduledPublishTime?: string;
    shareToFeed?: boolean;
    status: InstagramQueueStatus;
    attempts: number;
    enqueuedAt: string;
    nextAttemptAt?: string;
    mediaId?: string;
    containerId?: string;
    permalink?: string;
    publishedAt?: string;
    lastError?: string;
}

export interface InstagramAccountSummary {
    id: string;
    username: string;
    profilePictureUrl?: string;
}

export interface PublishReelInput {
    igUserId: string;
    accessToken: string;
    videoUrl: string;
    caption: string;
    shareToFeed?: boolean;
    thumbOffsetMs?: number;
    maxPollAttempts?: number;
    pollIntervalMs?: number;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
}

export interface PublishReelResult {
    mediaId: string;
    containerId: string;
    permalink?: string;
}

export class MetaApiError extends Error {
    constructor(
        message: string,
        public readonly status: number,
        public readonly code?: number,
        public readonly subcode?: number
    ) {
        super(message);
        this.name = 'MetaApiError';
    }

    get isTransient(): boolean {
        return this.status >= 500 || (this.subcode !== undefined && TRANSIENT_SUBCODES.has(this.subcode));
    }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function normalizeCaptionForInstagram(caption: string): string {
    let hashtagCount = 0;
    const capped = (caption || '')
        .trim()
        .replace(/(^|\s)(#[\p{L}\p{N}_]+)/gu, (_match, prefix: string, hashtag: string) => {
            hashtagCount += 1;
            return hashtagCount <= MAX_HASHTAGS ? `${prefix}${hashtag}` : '';
        })
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return capped.length > MAX_CAPTION_LENGTH ? capped.slice(0, MAX_CAPTION_LENGTH).trim() : capped;
}

export function isReelDue(item: InstagramReelQueueItem, nowMs: number = Date.now()): boolean {
    if (item.status === 'published' || item.status === 'publishing') return false;
    if (item.status === 'failed') {
        if (item.attempts >= MAX_REEL_ATTEMPTS) return false;
        if (item.nextAttemptAt && new Date(item.nextAttemptAt).getTime() > nowMs) return false;
    }
    if (!item.scheduledPublishTime) return true;
    const scheduledMs = new Date(item.scheduledPublishTime).getTime();
    return Number.isNaN(scheduledMs) || scheduledMs <= nowMs;
}

export function shouldPruneQueueItem(item: InstagramReelQueueItem, nowMs: number = Date.now()): boolean {
    if (item.status !== 'published' || !item.publishedAt) return false;
    const publishedMs = new Date(item.publishedAt).getTime();
    return !Number.isNaN(publishedMs) && nowMs - publishedMs > PRUNE_PUBLISHED_AFTER_MS;
}

export function computeNextRetryIso(attempts: number, nowMs: number = Date.now()): string {
    const delayMs = attempts <= 1 ? 15 * 60 * 1000 : 60 * 60 * 1000;
    return new Date(nowMs + delayMs).toISOString();
}

async function metaFetchJson(
    url: string,
    init: RequestInit,
    fetchImpl: typeof fetch
): Promise<any> {
    const res = await fetchImpl(url, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
        const err = data?.error;
        const msg = err?.message || `Meta Graph API request failed (HTTP ${res.status})`;
        const safeMsg = err?.error_user_msg ? `${msg} — ${err.error_user_msg}` : msg;
        throw new MetaApiError(safeMsg, res.status, err?.code, err?.error_subcode);
    }
    return data;
}

export async function discoverInstagramAccounts(
    accessToken: string,
    fetchImpl: typeof fetch = fetch
): Promise<InstagramAccountSummary[]> {
    const headers = { Authorization: `Bearer ${accessToken}` };
    const seen = new Set<string>();
    const results: InstagramAccountSummary[] = [];

    const push = (acc: any) => {
        if (!acc?.id || seen.has(String(acc.id))) return;
        seen.add(String(acc.id));
        results.push({
            id: String(acc.id),
            username: acc.username ? String(acc.username) : String(acc.id),
            profilePictureUrl: acc.profile_picture_url ? String(acc.profile_picture_url) : undefined,
        });
    };

    try {
        const assigned = await metaFetchJson(
            `${GRAPH_API_BASE}/me/assigned_instagram_accounts?fields=id,username,profile_picture_url`,
            { method: 'GET', headers },
            fetchImpl
        );
        for (const item of assigned?.data || []) push(item);
    } catch {
        // Fallback below handles portfolios backed by a Facebook Page link.
    }

    if (results.length === 0) {
        const pages = await metaFetchJson(
            `${GRAPH_API_BASE}/me/accounts?fields=instagram_business_account{id,username,profile_picture_url}`,
            { method: 'GET', headers },
            fetchImpl
        );
        for (const page of pages?.data || []) {
            if (page?.instagram_business_account) push(page.instagram_business_account);
        }
    }

    return results;
}

export async function checkPublishingQuota(
    igUserId: string,
    accessToken: string,
    fetchImpl: typeof fetch = fetch
): Promise<{ quotaUsage: number; quotaTotal: number } | null> {
    try {
        const data = await metaFetchJson(
            `${GRAPH_API_BASE}/${encodeURIComponent(igUserId)}/content_publishing_limit?fields=quota_usage,config`,
            { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
            fetchImpl
        );
        const entry = Array.isArray(data?.data) ? data.data[0] : data;
        const quotaUsage = Number(entry?.quota_usage);
        const quotaTotal = Number(entry?.config?.quota_total);
        if (Number.isFinite(quotaUsage) && Number.isFinite(quotaTotal) && quotaTotal > 0) {
            return { quotaUsage, quotaTotal };
        }
        return null;
    } catch {
        return null;
    }
}

export async function publishInstagramReel(input: PublishReelInput): Promise<PublishReelResult> {
    const fetchImpl = input.fetchImpl ?? fetch;
    const sleep = input.sleepImpl ?? defaultSleep;
    const maxPollAttempts = input.maxPollAttempts ?? 30;
    const pollIntervalMs = input.pollIntervalMs ?? 10_000;
    const caption = normalizeCaptionForInstagram(input.caption);
    const encodedUserId = encodeURIComponent(input.igUserId);
    const authHeader = { Authorization: `Bearer ${input.accessToken}` };

    const createParams = new URLSearchParams({
        media_type: 'REELS',
        video_url: input.videoUrl,
        caption,
        share_to_feed: input.shareToFeed === false ? 'false' : 'true',
    });
    if (input.thumbOffsetMs !== undefined && Number.isFinite(input.thumbOffsetMs)) {
        createParams.set('thumb_offset', String(Math.max(0, Math.round(input.thumbOffsetMs))));
    }

    let containerId = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const created = await metaFetchJson(
                `${GRAPH_API_BASE}/${encodedUserId}/media`,
                { method: 'POST', headers: authHeader, body: createParams },
                fetchImpl
            );
            if (!created?.id) throw new Error('Meta did not return a media container ID');
            containerId = String(created.id);
            break;
        } catch (err) {
            if (err instanceof MetaApiError && err.isTransient && attempt < 3) {
                await sleep(attempt * 15_000);
                continue;
            }
            throw err;
        }
    }

    let finished = false;
    for (let i = 0; i < maxPollAttempts; i++) {
        const statusData = await metaFetchJson(
            `${GRAPH_API_BASE}/${encodeURIComponent(containerId)}?fields=status_code,status`,
            { method: 'GET', headers: authHeader },
            fetchImpl
        );
        const code = statusData?.status_code;
        if (code === 'FINISHED') {
            finished = true;
            break;
        }
        if (code === 'ERROR' || code === 'EXPIRED') {
            throw new Error(`Instagram container ${containerId} failed with status ${code}: ${statusData?.status || 'no details'}`);
        }
        await sleep(pollIntervalMs);
    }

    if (!finished) {
        throw new Error(`Timed out waiting for Instagram container ${containerId} to finish processing`);
    }

    const published = await metaFetchJson(
        `${GRAPH_API_BASE}/${encodedUserId}/media_publish`,
        {
            method: 'POST',
            headers: authHeader,
            body: new URLSearchParams({ creation_id: containerId }),
        },
        fetchImpl
    );
    if (!published?.id) throw new Error('Meta did not return a published media ID');
    const mediaId = String(published.id);

    let permalink: string | undefined;
    try {
        const info = await metaFetchJson(
            `${GRAPH_API_BASE}/${encodeURIComponent(mediaId)}?fields=permalink`,
            { method: 'GET', headers: authHeader },
            fetchImpl
        );
        if (info?.permalink) permalink = String(info.permalink);
    } catch {
        // Non-fatal: the Reel is already live once media_publish succeeds.
    }

    return { mediaId, containerId, permalink };
}
