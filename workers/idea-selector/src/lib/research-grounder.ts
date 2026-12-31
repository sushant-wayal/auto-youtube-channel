import type Redis from 'ioredis';
import { google } from 'googleapis';
import GeminiClient from './gemini-client';
import { TrendingSignals, TrendingItem } from './trend-detector';
import { recordLlmUsage } from '../../../../shared/services/llm-usage-tracker';
import { evaluateSpamRules } from '../../../comment-reply/src/utils/spam-filter';
import {
    EvidenceSource,
    QueueIdeaItem,
    RESEARCH_COOLDOWN_MS,
    SpecialFormat,
    canonicalizeResearchKey,
} from '../../../../shared/services/content-formats';

export const USED_RESEARCH_ZSET_KEY = 'research:used_sources';
export const USED_COMMENTS_ZSET_KEY = 'research:used_comments';
export const BUCKET_HISTORY_LIST_KEY = 'pipeline:publish_history:buckets';

const BLOCK_PAGE_MARKERS = [
    'enable javascript',
    'verify you are human',
    'just a moment...',
    'access denied',
    '403 forbidden',
    'attention required! | cloudflare',
    'captcha',
    'subscribe to continue reading',
];

const STOP_WORDS = new Set([
    'the', 'a', 'an', 'of', 'in', 'to', 'for', 'on', 'with', 'at', 'by', 'from', 'as', 'is', 'was',
    'are', 'be', 'this', 'that', 'how', 'why', 'what', 'when', 'where', 'and', 'or', 'not', 'vs',
    'into', 'about', 'after', 'before', 'your', 'our', 'their', 'we', 'they', 'it', 'its',
]);

function isSafePublicUrl(rawUrl: string): boolean {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const host = u.hostname.toLowerCase();
        if (
            host === 'localhost' ||
            host.endsWith('.local') ||
            /^127\./.test(host) ||
            /^10\./.test(host) ||
            /^192\.168\./.test(host) ||
            /^169\.254\./.test(host) ||
            /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
            host === '::1' ||
            host === '0.0.0.0'
        ) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

export function stripHtmlToText(html: string): string {
    return html
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
        .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, ' ')
        .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, ' ')
        .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&#x27;/gi, "'")
        .replace(/\s+/g, ' ')
        .replace(/\s+([.,!?;:])/g, '$1')
        .trim();
}

function significantTokens(text: string): string[] {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .split(/\s+/)
        .filter(t => t.length >= 3 && !STOP_WORDS.has(t));
}

function overlapsHistoricalTitle(candidate: string, historicalTitles: string[]): boolean {
    const cTokens = new Set(significantTokens(candidate));
    if (cTokens.size === 0) return false;
    for (const hist of historicalTitles) {
        const hTokens = significantTokens(hist);
        if (hTokens.length === 0) continue;
        let matches = 0;
        for (const t of hTokens) {
            if (cTokens.has(t)) matches++;
        }
        const ratio = matches / Math.min(cTokens.size, hTokens.length);
        if (matches >= 3 && ratio >= 0.65) return true;
    }
    return false;
}

/** Load canonical research keys used within the 14-day cooldown window (and prune stale >30d entries). */
export async function loadBlockedResearchKeys(
    redis: Redis,
    queuedItems: QueueIdeaItem[] = [],
    cooldownMs: number = RESEARCH_COOLDOWN_MS,
    nowMs: number = Date.now(),
): Promise<Set<string>> {
    const minScore = nowMs - cooldownMs;
    const commentMinScore = nowMs - 90 * 24 * 60 * 60 * 1000;
    const [recentSources, recentComments] = await Promise.all([
        redis.zrangebyscore(USED_RESEARCH_ZSET_KEY, minScore, '+inf').catch(() => [] as string[]),
        redis.zrangebyscore(USED_COMMENTS_ZSET_KEY, commentMinScore, '+inf').catch(() => [] as string[]),
    ]);
    // Best-effort prune of expired keys older than 30d / 120d so sets stay bounded.
    void redis.zremrangebyscore(USED_RESEARCH_ZSET_KEY, '-inf', nowMs - 30 * 24 * 60 * 60 * 1000).catch(() => {});
    void redis.zremrangebyscore(USED_COMMENTS_ZSET_KEY, '-inf', nowMs - 120 * 24 * 60 * 60 * 1000).catch(() => {});

    const blocked = new Set<string>([...recentSources, ...recentComments]);
    for (const item of queuedItems) {
        for (const k of item.researchKeys || []) {
            const norm = canonicalizeResearchKey(k);
            if (norm) blocked.add(norm);
        }
        for (const u of item.sourceUrls || []) {
            const norm = canonicalizeResearchKey(u);
            if (norm) blocked.add(norm);
        }
        for (const s of item.evidenceDossier || []) {
            const norm = canonicalizeResearchKey(s.url);
            if (norm) blocked.add(norm);
        }
    }
    return blocked;
}

export function isResearchOnCooldown(keys: string[], blockedKeys: Set<string>): boolean {
    return keys.some(raw => {
        const key = canonicalizeResearchKey(raw);
        return Boolean(key && blockedKeys.has(key));
    });
}

export async function markResearchUsed(redis: Redis, keys: string[], nowMs: number = Date.now()): Promise<void> {
    const unique = Array.from(new Set(keys.map(canonicalizeResearchKey).filter(Boolean)));
    if (unique.length === 0) return;
    const sourceArgs: Array<string | number> = [];
    const commentArgs: Array<string | number> = [];
    for (const key of unique) {
        if (key.startsWith('comment:')) {
            commentArgs.push(nowMs, key);
        } else {
            sourceArgs.push(nowMs, key);
        }
    }
    if (sourceArgs.length > 0) {
        await redis.zadd(USED_RESEARCH_ZSET_KEY, ...sourceArgs).catch(() => {});
    }
    if (commentArgs.length > 0) {
        await redis.zadd(USED_COMMENTS_ZSET_KEY, ...commentArgs).catch(() => {});
    }
}

/** Fetch readable text excerpt from a public web page; returns null on failure, block page, or thin content. */
export async function fetchReadableExcerpt(url: string, maxChars: number = 2200, minChars: number = 380): Promise<string | null> {
    if (!isSafePublicUrl(url)) return null;
    try {
        const res = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; AutoYouTubeResearcher/1.0)',
                'Accept': 'text/html,text/plain;q=0.9',
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(9_000),
        });
        if (!res.ok) return null;
        const ctype = (res.headers.get('content-type') || '').toLowerCase();
        if (!ctype.includes('text/html') && !ctype.includes('text/plain')) return null;
        const raw = await res.text();
        if (!raw || raw.length < minChars) return null;
        const text = ctype.includes('text/html') ? stripHtmlToText(raw.slice(0, 250_000)) : raw.replace(/\s+/g, ' ').trim();
        if (text.length < minChars) return null;
        const lowerSample = text.slice(0, 1200).toLowerCase();
        if (BLOCK_PAGE_MARKERS.some(m => lowerSample.includes(m))) return null;
        return text.slice(0, maxChars);
    } catch {
        return null;
    }
}

interface HnStoryHit {
    objectID: string;
    title?: string;
    url?: string;
    points?: number;
    num_comments?: number;
    created_at?: string;
    story_text?: string;
}

async function searchHnStories(query: string, numericFilters = 'points>60', hitsPerPage = 25): Promise<HnStoryHit[]> {
    const params = new URLSearchParams({
        query,
        tags: 'story',
        hitsPerPage: String(hitsPerPage),
        numericFilters,
    });
    const res = await fetch(`https://hn.algolia.com/api/v1/search?${params.toString()}`, {
        headers: { 'User-Agent': 'AutoYouTubeResearcher/1.0' },
        signal: AbortSignal.timeout(9_000),
    });
    if (!res.ok) return [];
    const data = await res.json() as { hits?: HnStoryHit[] };
    return (data.hits || []).filter(h => h.objectID && h.title);
}

async function fetchHnTopComments(objectId: string, limit: number = 5): Promise<string[]> {
    try {
        const res = await fetch(`https://hn.algolia.com/api/v1/items/${encodeURIComponent(objectId)}`, {
            headers: { 'User-Agent': 'AutoYouTubeResearcher/1.0' },
            signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) return [];
        const data = await res.json() as { children?: Array<{ author?: string; text?: string; children?: unknown[] }> };
        const comments: string[] = [];
        for (const child of data.children || []) {
            if (!child?.text) continue;
            const cleaned = stripHtmlToText(child.text);
            if (cleaned.length < 70) continue;
            comments.push(child.author ? `${child.author}: ${cleaned.slice(0, 320)}` : cleaned.slice(0, 320));
            if (comments.length >= limit) break;
        }
        return comments;
    } catch {
        return [];
    }
}

async function runResearchJsonPrompt<T>(feature: string, prompt: string, temperature = 0.4): Promise<T | null> {
    const gemini = GeminiClient.getInstance().getGenAI();
    const models = [
        process.env.GEMINI_MODEL,
        'gemini-3.8-flash',
        'gemini-3-flash-preview',
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
    ].filter((m): m is string => Boolean(m));
    for (const model of models) {
        try {
            const res = await gemini.models.generateContent({
                model,
                contents: prompt,
                config: { temperature, responseMimeType: 'application/json' },
            });
            await recordLlmUsage({ feature, model, usageMetadata: res.usageMetadata });
            if (!res.text) continue;
            return JSON.parse(res.text) as T;
        } catch (err: any) {
            console.warn(`⚠️ [${feature}] Gemini ${model} failed: ${err?.message || err}`);
        }
    }
    return null;
}

function getGenreSearchQueries(genre: string): { postmortem: string[]; origin: string[] } {
    const g = genre.toLowerCase();
    if (g === 'space' || g === 'astronomy' || g === 'physics') {
        return {
            postmortem: ['NASA anomaly investigation report', 'spacecraft failure postmortem'],
            origin: ['history of Apollo guidance computer', 'origin of space telescope design'],
        };
    }
    if (g === 'history' || g === 'ancient') {
        return {
            postmortem: ['engineering disaster investigation report', 'collapse root cause report'],
            origin: ['history of ancient invention origin', 'why this historical design survived'],
        };
    }
    if (g === 'finance' || g === 'business' || g === 'economics') {
        return {
            postmortem: ['trading outage postmortem SEC report', 'company collapse forensic report'],
            origin: ['history of financial market invention', 'why banking system works this way'],
        };
    }
    return {
        postmortem: ['postmortem outage incident', '"incident report" OR "root cause" outage'],
        origin: ['"history of" OR "why we" programming RFC', '"design of" database OR linux OR protocol'],
    };
}

function itemCandidateKeys(item: Pick<TrendingItem, 'id' | 'source' | 'url' | 'permalink' | 'title'>): string[] {
    const keys: string[] = [];
    if (item.id && item.source === 'hackernews') keys.push(`hn:${item.id}`);
    if (item.id && item.source === 'reddit') keys.push(`reddit:${item.id}`);
    if (item.url) keys.push(canonicalizeResearchKey(item.url));
    if (item.permalink) keys.push(canonicalizeResearchKey(item.permalink));
    const slug = canonicalizeResearchKey(item.title);
    if (slug) keys.push(slug);
    return keys.filter(Boolean);
}

/** Format 1: Incident Autopsy — strictly requires a real fetched public postmortem/incident report. */
export async function buildPostmortemCandidate(
    blockedKeys: Set<string>,
    historicalTitles: string[],
    genre: string = 'tech',
): Promise<QueueIdeaItem | null> {
    const queries = getGenreSearchQueries(genre).postmortem;
    const seenIds = new Set<string>();
    const hits: HnStoryHit[] = [];
    for (const q of queries) {
        const found = await searchHnStories(q, 'points>80', 25).catch(() => []);
        for (const h of found) {
            if (!seenIds.has(h.objectID)) {
                seenIds.add(h.objectID);
                hits.push(h);
            }
        }
    }
    hits.sort((a, b) => (b.points || 0) - (a.points || 0));

    for (const hit of hits.slice(0, 12)) {
        if (!hit.url || !hit.title) continue;
        if (overlapsHistoricalTitle(hit.title, historicalTitles)) continue;
        const baseKeys = [`hn:${hit.objectID}`, canonicalizeResearchKey(hit.url), canonicalizeResearchKey(hit.title)];
        if (isResearchOnCooldown(baseKeys, blockedKeys)) continue;

        const [excerpt, comments] = await Promise.all([
            fetchReadableExcerpt(hit.url, 3000, 500),
            fetchHnTopComments(hit.objectID, 5),
        ]);
        if (!excerpt) continue;

        const framed = await runResearchJsonPrompt<{
            eligible?: boolean;
            topic?: string;
            entityKey?: string;
            curiosityAngle?: string;
            reasoning?: string;
            suggestedAngles?: string[];
        }>('research_postmortem_frame', `Evaluate this real incident report for an "Incident Autopsy" forensic YouTube documentary.
Article title: ${hit.title}
URL: ${hit.url}
Published: ${hit.created_at || 'unknown'}
Excerpt: ${excerpt.slice(0, 2200)}
Top HN comments: ${comments.slice(0, 4).join(' | ')}

Reject (eligible: false) if this is NOT a real concrete incident/outage/bug postmortem with specific technical cause-and-effect details (e.g., generic advice, listicle, hiring post, product pitch).
Return JSON: { "eligible": boolean, "topic": "short specific episode title/topic", "entityKey": "short-lowercase-incident-slug", "curiosityAngle": "Failure Mode", "reasoning": "why real evidence supports this", "suggestedAngles": ["angle1", "angle2"] }`);

        if (!framed?.eligible || !framed.topic) continue;
        const entityKey = framed.entityKey ? canonicalizeResearchKey(`entity:${framed.entityKey}`) : canonicalizeResearchKey(hit.title);
        const allKeys = Array.from(new Set([...baseKeys, entityKey].filter(Boolean)));
        if (isResearchOnCooldown(allKeys, blockedKeys)) continue;

        const evidenceDossier: EvidenceSource[] = [
            {
                url: hit.url,
                title: hit.title,
                sourceType: 'postmortem',
                excerpt,
                publishedAt: hit.created_at?.slice(0, 10),
                comments,
            },
        ];
        return {
            topic: framed.topic.trim(),
            contentType: 'format',
            format: 'postmortem',
            curiosityAngle: framed.curiosityAngle || 'Failure Mode',
            reasoning: framed.reasoning,
            suggestedAngles: framed.suggestedAngles,
            sourceUrls: [hit.url, `https://news.ycombinator.com/item?id=${hit.objectID}`],
            evidenceDossier,
            researchKeys: allKeys,
        };
    }
    return null;
}

/** Format 2: Origin Story — strictly requires a real fetched historical/RFC/primary source. */
export async function buildOriginStoryCandidate(
    blockedKeys: Set<string>,
    historicalTitles: string[],
    genre: string = 'tech',
): Promise<QueueIdeaItem | null> {
    const queries = getGenreSearchQueries(genre).origin;
    const seenIds = new Set<string>();
    const hits: HnStoryHit[] = [];
    for (const q of queries) {
        const found = await searchHnStories(q, 'points>100', 25).catch(() => []);
        for (const h of found) {
            if (!seenIds.has(h.objectID)) {
                seenIds.add(h.objectID);
                hits.push(h);
            }
        }
    }
    hits.sort((a, b) => (b.points || 0) - (a.points || 0));

    for (const hit of hits.slice(0, 12)) {
        if (!hit.url || !hit.title) continue;
        if (overlapsHistoricalTitle(hit.title, historicalTitles)) continue;
        const baseKeys = [`hn:${hit.objectID}`, canonicalizeResearchKey(hit.url), canonicalizeResearchKey(hit.title)];
        if (isResearchOnCooldown(baseKeys, blockedKeys)) continue;

        const [excerpt, comments] = await Promise.all([
            fetchReadableExcerpt(hit.url, 3000, 500),
            fetchHnTopComments(hit.objectID, 5),
        ]);
        if (!excerpt) continue;

        const framed = await runResearchJsonPrompt<{
            eligible?: boolean;
            topic?: string;
            entityKey?: string;
            curiosityAngle?: string;
            reasoning?: string;
            suggestedAngles?: string[];
        }>('research_origin_frame', `Evaluate this real primary/historical article for an "Origin Story" archival documentary video.
Article title: ${hit.title}
URL: ${hit.url}
Published: ${hit.created_at || 'unknown'}
Excerpt: ${excerpt.slice(0, 2200)}
Top HN comments: ${comments.slice(0, 4).join(' | ')}

Reject (eligible: false) if this is just a release announcement, tutorial, opinion rant, or lacks concrete historical constraints/design evolution facts.
Return JSON: { "eligible": boolean, "topic": "short intriguing Origin Story topic", "entityKey": "short-lowercase-subject-slug", "curiosityAngle": "Surprising Truth", "reasoning": "historical hook backed by the source", "suggestedAngles": ["angle1", "angle2"] }`);

        if (!framed?.eligible || !framed.topic) continue;
        const entityKey = framed.entityKey ? canonicalizeResearchKey(`entity:${framed.entityKey}`) : canonicalizeResearchKey(hit.title);
        const allKeys = Array.from(new Set([...baseKeys, entityKey].filter(Boolean)));
        if (isResearchOnCooldown(allKeys, blockedKeys)) continue;

        return {
            topic: framed.topic.trim(),
            contentType: 'format',
            format: 'origin_story',
            curiosityAngle: framed.curiosityAngle || 'Surprising Truth',
            reasoning: framed.reasoning,
            suggestedAngles: framed.suggestedAngles,
            sourceUrls: [hit.url, `https://news.ycombinator.com/item?id=${hit.objectID}`],
            evidenceDossier: [
                {
                    url: hit.url,
                    title: hit.title,
                    sourceType: 'rfc',
                    excerpt,
                    publishedAt: hit.created_at?.slice(0, 10),
                    comments,
                },
            ],
            researchKeys: allKeys,
        };
    }
    return null;
}

/** Format 3: Field Notes — strictly requires 3 distinct, uncooled, substantive trending stories. */
export async function buildFieldNotesCandidate(
    signals: TrendingSignals | undefined,
    blockedKeys: Set<string>,
): Promise<QueueIdeaItem | null> {
    if (!signals) return null;
    const pool: TrendingItem[] = [
        ...signals.hackerNews.slice().sort((a, b) => (b.score || 0) - (a.score || 0)),
        ...signals.reddit.slice().sort((a, b) => (b.score || 0) - (a.score || 0)),
    ];

    const picked: EvidenceSource[] = [];
    const collectedKeys: string[] = [];
    const pickedUrls: string[] = [];
    const pickedTitles: string[] = [];

    for (const item of pool) {
        if (picked.length >= 3) break;
        const keys = itemCandidateKeys(item);
        if (keys.length === 0 || isResearchOnCooldown(keys, blockedKeys)) continue;
        if (overlapsHistoricalTitle(item.title, pickedTitles)) continue;

        let excerpt = item.selftext?.trim() || '';
        let comments: string[] = [];
        const targetUrl = item.url || item.permalink || '';

        if (item.source === 'hackernews' && item.id) {
            const [fetchedExcerpt, hnComments] = await Promise.all([
                item.url ? fetchReadableExcerpt(item.url, 1500, 350) : Promise.resolve(null),
                fetchHnTopComments(item.id, 4),
            ]);
            if (fetchedExcerpt) excerpt = fetchedExcerpt;
            comments = hnComments;
        } else if (item.url && item.url !== item.permalink) {
            const fetchedExcerpt = await fetchReadableExcerpt(item.url, 1500, 350);
            if (fetchedExcerpt) excerpt = fetchedExcerpt;
        }

        // Require real readable substance (article text OR real developer debate comments).
        if (excerpt.length < 250 && comments.length < 2) continue;

        picked.push({
            url: targetUrl,
            title: item.title,
            sourceType: item.source === 'hackernews' ? 'hn' : 'reddit',
            excerpt: excerpt || item.title,
            comments,
        });
        collectedKeys.push(...keys);
        if (targetUrl) pickedUrls.push(targetUrl);
        if (item.permalink && item.permalink !== targetUrl) pickedUrls.push(item.permalink);
        pickedTitles.push(item.title);
    }

    // Never force Field Notes with fewer than 3 real stories.
    if (picked.length < 3) return null;

    const framed = await runResearchJsonPrompt<{
        topic?: string;
        curiosityAngle?: string;
        reasoning?: string;
    }>('research_field_notes_frame', `Create one punchy YouTube title/topic line for a weekly "Field Notes" engineering dispatch covering these EXACT 3 real stories:
${picked.map((p, i) => `${i + 1}. ${p.title} (${p.url})\n   ${p.excerpt.slice(0, 260)}`).join('\n')}
Return JSON: { "topic": "short crisp headline tying the week together (<= 75 chars)", "curiosityAngle": "Tradeoff", "reasoning": "one sentence why these 3 stories matter this week" }`, 0.5);

    const weekSlug = new Date().toISOString().slice(0, 10);
    return {
        topic: framed?.topic?.trim() || `Field Notes: ${picked[0].title.slice(0, 50)}`,
        contentType: 'format',
        format: 'field_notes',
        curiosityAngle: framed?.curiosityAngle || 'Tradeoff',
        reasoning: framed?.reasoning || '3 verified high-signal stories from HN/Reddit.',
        sourceUrls: Array.from(new Set(pickedUrls)),
        evidenceDossier: picked,
        researchKeys: Array.from(new Set([...collectedKeys, `entity:field-notes-${weekSlug}`])),
    };
}

/** Format 4: Viewer Mailbag — strictly requires a real substantive uncooled YouTube comment + grounded source. */
export async function buildViewerMailbagCandidate(
    blockedKeys: Set<string>,
): Promise<QueueIdeaItem | null> {
    if (!process.env.YT_CLIENT_ID || !process.env.YT_CLIENT_SECRET || !process.env.YT_REFRESH_TOKEN) {
        return null;
    }

    interface CandidateComment {
        commentId: string;
        videoId: string;
        author: string;
        text: string;
        likeCount: number;
        publishedAt: string;
    }

    const candidates: CandidateComment[] = [];
    try {
        const oauth2 = new google.auth.OAuth2(process.env.YT_CLIENT_ID, process.env.YT_CLIENT_SECRET);
        oauth2.setCredentials({ refresh_token: process.env.YT_REFRESH_TOKEN });
        const youtube = google.youtube({ version: 'v3', auth: oauth2 });

        const ch = await youtube.channels.list({ part: ['id'], mine: true });
        const channelId = ch.data.items?.[0]?.id;
        if (!channelId) return null;

        const threads = await youtube.commentThreads.list({
            part: ['snippet'],
            allThreadsRelatedToChannelId: channelId,
            order: 'time',
            maxResults: 60,
        });

        for (const item of threads.data.items || []) {
            const top = item.snippet?.topLevelComment;
            const commentId = top?.id;
            const videoId = item.snippet?.videoId;
            const snippet = top?.snippet;
            if (!commentId || !videoId || !snippet) continue;
            if (snippet.authorChannelId?.value === channelId) continue;
            if (isResearchOnCooldown([`comment:${commentId}`], blockedKeys)) continue;

            const text = (snippet.textOriginal || snippet.textDisplay || '').trim();
            if (text.length < 30 || evaluateSpamRules(text).isSpam) continue;

            candidates.push({
                commentId,
                videoId,
                author: snippet.authorDisplayName || 'Viewer',
                text: text.slice(0, 800),
                likeCount: snippet.likeCount || 0,
                publishedAt: snippet.publishedAt || '',
            });
        }
    } catch (err: any) {
        console.warn(`⚠️ [ViewerMailbag] Comment fetch skipped: ${err?.message || err}`);
        return null;
    }

    if (candidates.length === 0) return null;

    const picked = await runResearchJsonPrompt<{
        eligible?: boolean;
        selectedIndex?: number;
        topic?: string;
        searchQuery?: string;
        reasoning?: string;
    }>('research_mailbag_select', `Pick the SINGLE sharpest substantive technical question, critique, or correction from these real viewer comments to answer in a 5-7 minute "Viewer Mailbag" video.
Ignore praise ("great video!"), vague comments, jokes, or off-topic remarks. If NONE deserve a full deep-dive video, return { "eligible": false }.

COMMENTS:
${candidates.slice(0, 20).map((c, i) => `${i}. [@${c.author}, ${c.likeCount} likes] "${c.text}"`).join('\n')}

Return JSON: { "eligible": boolean, "selectedIndex": 0, "topic": "crisp YouTube question/correction topic", "searchQuery": "3-5 keyword search query to verify the answer against primary sources", "reasoning": "why this comment makes a strong episode" }`, 0.3);

    if (!picked?.eligible || typeof picked.selectedIndex !== 'number') return null;
    const chosen = candidates[picked.selectedIndex];
    if (!chosen || !picked.topic || !picked.searchQuery) return null;

    const backingSources = await findGroundingSourcesForQuery(picked.searchQuery, blockedKeys, 2);
    if (backingSources.sources.length === 0) return null;

    const ytCommentUrl = `https://www.youtube.com/watch?v=${chosen.videoId}&lc=${chosen.commentId}`;
    const evidenceDossier: EvidenceSource[] = [
        {
            url: ytCommentUrl,
            title: `Viewer comment by ${chosen.author}`,
            sourceType: 'comment',
            author: chosen.author,
            publishedAt: chosen.publishedAt.slice(0, 10),
            excerpt: chosen.text,
        },
        ...backingSources.sources,
    ];

    return {
        topic: picked.topic.trim(),
        contentType: 'format',
        format: 'viewer_mailbag',
        curiosityAngle: 'Question',
        reasoning: picked.reasoning,
        sourceUrls: [ytCommentUrl, ...backingSources.sourceUrls],
        evidenceDossier,
        researchKeys: Array.from(new Set([`comment:${chosen.commentId}`, ...backingSources.keys])),
    };
}

/** Find 1-2 real uncooled HN/web sources to ground any standalone/series topic or mailbag answer. */
export async function findGroundingSourcesForQuery(
    query: string,
    blockedKeys: Set<string>,
    maxSources: number = 2,
): Promise<{ sources: EvidenceSource[]; sourceUrls: string[]; keys: string[] }> {
    const cleanQuery = significantTokens(query).slice(0, 5).join(' ');
    if (!cleanQuery) return { sources: [], sourceUrls: [], keys: [] };

    const hits = await searchHnStories(cleanQuery, 'points>20', 12).catch(() => []);
    const sources: EvidenceSource[] = [];
    const sourceUrls: string[] = [];
    const keys: string[] = [];

    for (const hit of hits) {
        if (sources.length >= maxSources) break;
        if (!hit.url || !hit.title) continue;
        const candidateKeys = [`hn:${hit.objectID}`, canonicalizeResearchKey(hit.url)];
        if (isResearchOnCooldown(candidateKeys, blockedKeys)) continue;

        const [excerpt, comments] = await Promise.all([
            fetchReadableExcerpt(hit.url, 1800, 350),
            fetchHnTopComments(hit.objectID, 3),
        ]);
        if (!excerpt && comments.length < 2) continue;

        sources.push({
            url: hit.url,
            title: hit.title,
            sourceType: 'blog',
            excerpt: excerpt || hit.title,
            publishedAt: hit.created_at?.slice(0, 10),
            comments,
        });
        sourceUrls.push(hit.url);
        keys.push(...candidateKeys);
    }

    return { sources, sourceUrls, keys: Array.from(new Set(keys.filter(Boolean))) };
}

/** Try the 4 special formats in least-recently-used order, returning the first with real uncooled evidence. */
export async function findNextEligibleFormatIdea(params: {
    formatOrder: SpecialFormat[];
    signals?: TrendingSignals;
    blockedKeys: Set<string>;
    historicalTitles: string[];
    genre: string;
}): Promise<QueueIdeaItem | null> {
    for (const fmt of params.formatOrder) {
        try {
            let candidate: QueueIdeaItem | null = null;
            if (fmt === 'viewer_mailbag') {
                candidate = await buildViewerMailbagCandidate(params.blockedKeys);
            } else if (fmt === 'field_notes') {
                candidate = await buildFieldNotesCandidate(params.signals, params.blockedKeys);
            } else if (fmt === 'postmortem') {
                candidate = await buildPostmortemCandidate(params.blockedKeys, params.historicalTitles, params.genre);
            } else if (fmt === 'origin_story') {
                candidate = await buildOriginStoryCandidate(params.blockedKeys, params.historicalTitles, params.genre);
            }
            if (candidate) {
                console.error(`🎬 Verified [${fmt}] candidate with ${candidate.evidenceDossier?.length || 0} real source(s): "${candidate.topic}"`);
                return candidate;
            }
            console.error(`⏭️ Skipping [${fmt}] — no uncooled, substantive research material available right now.`);
        } catch (err: any) {
            console.warn(`⚠️ Format builder [${fmt}] failed (non-fatal, skipping): ${err?.message || err}`);
        }
    }
    return null;
}
