import assert from 'assert';
import {
    GRAPH_API_BASE,
    InstagramReelQueueItem,
    computeNextRetryIso,
    discoverInstagramAccounts,
    isReelDue,
    normalizeCaptionForInstagram,
    publishInstagramReel,
    shouldPruneQueueItem,
} from '../shared/services/instagram-reels-service';

function makeJsonResponse(body: any, status: number = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

async function testCaptionNormalization() {
    const raw = '  Line one.\n\n\n\nLine two #One #Two #Three #Four #Five #Six #Seven  ';
    const norm = normalizeCaptionForInstagram(raw);
    assert.strictEqual(norm, 'Line one.\n\nLine two #One #Two #Three #Four #Five');

    const long = 'a'.repeat(2500);
    assert.strictEqual(normalizeCaptionForInstagram(long).length, 2200);
}

async function testQueueSchedulingAndPruning() {
    const now = Date.parse('2027-01-01T08:00:00.000Z');
    const base: InstagramReelQueueItem = {
        shortId: 'v1-short-0',
        videoId: 'v1',
        shortIndex: 0,
        videoUrl: 'https://res.cloudinary.com/demo/video/upload/short.mp4',
        caption: 'Test',
        status: 'pending',
        attempts: 0,
        enqueuedAt: '2027-01-01T06:00:00.000Z',
    };

    assert.strictEqual(isReelDue({ ...base, scheduledPublishTime: '2027-01-01T07:59:00.000Z' }, now), true);
    assert.strictEqual(isReelDue({ ...base, scheduledPublishTime: '2027-01-01T08:01:00.000Z' }, now), false);
    assert.strictEqual(isReelDue({ ...base, status: 'published' }, now), false);
    assert.strictEqual(isReelDue({ ...base, status: 'publishing' }, now), false);
    assert.strictEqual(isReelDue({ ...base, status: 'failed', attempts: 3 }, now), false);
    assert.strictEqual(
        isReelDue({ ...base, status: 'failed', attempts: 1, nextAttemptAt: '2027-01-01T08:10:00.000Z' }, now),
        false
    );
    assert.strictEqual(
        isReelDue({ ...base, status: 'failed', attempts: 1, nextAttemptAt: '2027-01-01T07:50:00.000Z' }, now),
        true
    );

    assert.strictEqual(computeNextRetryIso(1, now), '2027-01-01T08:15:00.000Z');
    assert.strictEqual(computeNextRetryIso(2, now), '2027-01-01T09:00:00.000Z');

    assert.strictEqual(
        shouldPruneQueueItem({ ...base, status: 'published', publishedAt: '2026-12-01T00:00:00.000Z' }, now),
        true
    );
    assert.strictEqual(
        shouldPruneQueueItem({ ...base, status: 'published', publishedAt: '2026-12-30T00:00:00.000Z' }, now),
        false
    );
}

async function testPublishFlowWithTransientRetry() {
    const calls: string[] = [];
    let createCount = 0;
    let pollCount = 0;

    const mockFetch: typeof fetch = async (url, init) => {
        const u = String(url);
        calls.push(`${init?.method || 'GET'} ${u}`);
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        assert.strictEqual(auth, 'Bearer test-token', 'Token must be sent via Authorization header');

        if (u === `${GRAPH_API_BASE}/17841400/media`) {
            createCount++;
            if (createCount === 1) {
                return makeJsonResponse(
                    { error: { message: 'Temporary failure', error_subcode: 2207076 } },
                    400
                );
            }
            const body = init?.body as URLSearchParams;
            assert.strictEqual(body.get('media_type'), 'REELS');
            assert.strictEqual(body.get('share_to_feed'), 'true');
            assert.strictEqual(body.get('caption'), 'Hello #Tech #Dev');
            return makeJsonResponse({ id: 'cont-123' });
        }
        if (u.startsWith(`${GRAPH_API_BASE}/cont-123?fields=status_code`)) {
            pollCount++;
            return makeJsonResponse({ status_code: pollCount === 1 ? 'IN_PROGRESS' : 'FINISHED' });
        }
        if (u === `${GRAPH_API_BASE}/17841400/media_publish`) {
            const body = init?.body as URLSearchParams;
            assert.strictEqual(body.get('creation_id'), 'cont-123');
            return makeJsonResponse({ id: 'media-999' });
        }
        if (u.startsWith(`${GRAPH_API_BASE}/media-999?fields=permalink`)) {
            return makeJsonResponse({ permalink: 'https://www.instagram.com/reel/ABC/' });
        }
        throw new Error(`Unexpected fetch call: ${u}`);
    };

    const result = await publishInstagramReel({
        igUserId: '17841400',
        accessToken: 'test-token',
        videoUrl: 'https://res.cloudinary.com/demo/video/upload/short.mp4',
        caption: 'Hello #Tech #Dev',
        fetchImpl: mockFetch,
        sleepImpl: async () => {},
        pollIntervalMs: 1,
    });

    assert.deepStrictEqual(result, {
        mediaId: 'media-999',
        containerId: 'cont-123',
        permalink: 'https://www.instagram.com/reel/ABC/',
    });
    assert.strictEqual(createCount, 2, 'Should retry transient subcode 2207076');
    assert.strictEqual(pollCount, 2, 'Should poll until FINISHED');
}

async function testDiscoverAccountsFallback() {
    const mockFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.includes('/me/assigned_instagram_accounts')) {
            return makeJsonResponse({ data: [] });
        }
        if (u.includes('/me/accounts')) {
            return makeJsonResponse({
                data: [
                    { instagram_business_account: { id: '999', username: 'whythisintech' } },
                ],
            });
        }
        throw new Error(`Unexpected URL: ${u}`);
    };

    const accounts = await discoverInstagramAccounts('tok', mockFetch);
    assert.deepStrictEqual(accounts, [{ id: '999', username: 'whythisintech', profilePictureUrl: undefined }]);
}

async function main() {
    await testCaptionNormalization();
    await testQueueSchedulingAndPruning();
    await testPublishFlowWithTransientRetry();
    await testDiscoverAccountsFallback();
    console.log('✅ All Instagram Reels tests passed!');
}

main().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
