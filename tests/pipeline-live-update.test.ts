import assert from 'assert';
import { computePipelineProgress } from '../website/lib/pipeline-progress/aggregator';
import {
    buildLiveNotificationPayload,
    clearWarmLiveNotifCache,
    LIVE_NOTIF_MIN_INTERVAL_MS,
    LIVE_NOTIF_MIN_PCT_DELTA,
    sendLivePipelineUpdate,
    sendTerminalLiveUpdate,
    shouldSendLiveUpdate,
} from '../website/lib/pipeline-progress/live-notifier';

class MockRedis {
    kv = new Map<string, string>();
    hashes = new Map<string, Record<string, string>>();
    commands = 0;

    pipeline() {
        const ops: Array<() => [null, unknown]> = [];
        const self = this;
        const pipe = {
            get(key: string) {
                ops.push(() => {
                    self.commands++;
                    return [null, self.kv.get(key) ?? null];
                });
                return pipe;
            },
            hgetall(key: string) {
                ops.push(() => {
                    self.commands++;
                    return [null, { ...(self.hashes.get(key) || {}) }];
                });
                return pipe;
            },
            async exec() {
                return ops.map(fn => fn());
            },
        };
        return pipe;
    }

    async set(key: string, val: string) {
        this.commands++;
        this.kv.set(key, val);
        return 'OK';
    }
}

async function run() {
    const now = 1_700_000_000_000;

    // 1. Payload derives pct & stage strictly from computePipelineProgress()
    const summary = computePipelineProgress({
        runId: 'run-42',
        attempt: 1,
        videoId: 'vid-42',
        videoTitle: 'Why AI Agents Are Changing Everything',
        overallStatusRaw: 'running',
        expectedScenes: 4,
        expectedShorts: 2,
        stageRecords: {
            populateIdeas: {
                stageId: 'populateIdeas', runId: 'run-42', attempt: 1, seq: 1,
                status: 'success', measurability: 'partial', verifiedPct: 100,
                completedUnits: 1, totalUnits: 1, currentActivity: 'Done',
                heartbeatAt: new Date(now).toISOString(), staleAfterMs: 180_000, updatedAt: new Date(now).toISOString(),
            },
            generateScript: {
                stageId: 'generateScript', runId: 'run-42', attempt: 1, seq: 2,
                status: 'success', measurability: 'opaque', verifiedPct: 100,
                completedUnits: 1, totalUnits: 1, currentActivity: 'Done',
                heartbeatAt: new Date(now).toISOString(), staleAfterMs: 180_000, updatedAt: new Date(now).toISOString(),
            },
            renderScenes: {
                stageId: 'renderScenes', runId: 'run-42', attempt: 1, seq: 3,
                status: 'running', measurability: 'direct', verifiedPct: 50,
                completedUnits: 2, totalUnits: 4, currentActivity: 'Rendering scene 3/4',
                heartbeatAt: new Date(now).toISOString(), staleAfterMs: 180_000, updatedAt: new Date(now).toISOString(),
            },
        },
        nowMs: now,
    });

    const payload = buildLiveNotificationPayload(summary, { seqTs: now });
    assert.strictEqual(payload.type, 'pipeline_progress');
    assert.strictEqual(payload.runId, 'run-42');
    assert.strictEqual(payload.stageId, 'renderScenes');
    assert.strictEqual(payload.stageLabel, 'Render Scenes');
    assert.strictEqual(payload.pct, Math.round(summary.overall.displayPct));
    assert.strictEqual(payload.videoTitle, 'Why AI Agents Are Changing Everything');
    assert.strictEqual(payload.completedUnits, 2);
    assert.strictEqual(payload.totalUnits, 4);

    // 2. Throttle & stale-guard rules
    assert.strictEqual(shouldSendLiveUpdate(null, payload, now).send, true, 'initial send');

    const prev = {
        attempt: 1, seqTs: now, status: 'running' as const, pct: payload.pct,
        stageId: payload.stageId, stageLabel: payload.stageLabel, videoTitle: payload.videoTitle, sentAt: now,
    };
    assert.strictEqual(shouldSendLiveUpdate(prev, payload, now + 5000).reason, 'unchanged');
    if (LIVE_NOTIF_MIN_PCT_DELTA > 1) {
        assert.strictEqual(
            shouldSendLiveUpdate(prev, { ...payload, pct: payload.pct + LIVE_NOTIF_MIN_PCT_DELTA - 1 }, now + 60_000).reason,
            'below_pct_threshold'
        );
    } else {
        assert.strictEqual(
            shouldSendLiveUpdate(prev, { ...payload, pct: payload.pct }, now + 60_000).reason,
            'unchanged'
        );
    }
    assert.strictEqual(
        shouldSendLiveUpdate(prev, { ...payload, pct: payload.pct + LIVE_NOTIF_MIN_PCT_DELTA }, now + 1000).reason,
        'cooldown'
    );
    assert.strictEqual(
        shouldSendLiveUpdate(prev, { ...payload, pct: payload.pct + LIVE_NOTIF_MIN_PCT_DELTA }, now + LIVE_NOTIF_MIN_INTERVAL_MS).send,
        true,
        'delta after cooldown sends'
    );
    assert.strictEqual(
        shouldSendLiveUpdate(prev, { ...payload, stageId: 'assembleLongForm', stageLabel: 'Assemble Video' }, now + 1000).reason,
        'stage_changed'
    );
    assert.strictEqual(
        shouldSendLiveUpdate({ ...prev, completedUnits: 2 }, { ...payload, completedUnits: 3 }, now + 1000).reason,
        'unit_completed'
    );
    assert.strictEqual(
        shouldSendLiveUpdate(prev, { ...payload, attempt: 0 }, now + 60_000).reason,
        'stale_attempt'
    );

    const terminalPrev = { ...prev, status: 'success' as const, pct: 100 };
    assert.strictEqual(shouldSendLiveUpdate(terminalPrev, payload, now + 60_000).reason, 'already_terminal');
    assert.strictEqual(shouldSendLiveUpdate(terminalPrev, { ...payload, status: 'success' }, now + 60_000).reason, 'duplicate_terminal');
    assert.strictEqual(shouldSendLiveUpdate(terminalPrev, { ...payload, attempt: 2 }, now + 60_000).reason, 'new_attempt');

    // 3. Redis budget & data-only Expo Push payload checks
    clearWarmLiveNotifCache();
    const redis = new MockRedis();
    redis.kv.set('push:token', 'ExponentPushToken[test-token]');
    redis.hashes.set('pipeline:run:run-42:meta', {
        videoId: 'vid-42', videoTitle: 'Why AI Agents Are Changing Everything', attempt: '1', overallStatus: 'running',
    });
    redis.hashes.set('pipeline:run:run-42:stages', {
        renderScenes: JSON.stringify({
            stageId: 'renderScenes', runId: 'run-42', attempt: 1, seq: 1,
            status: 'running', measurability: 'direct', verifiedPct: 50,
            completedUnits: 2, totalUnits: 4, currentActivity: 'Rendering scene 3/4',
            heartbeatAt: new Date(now).toISOString(), staleAfterMs: 180_000, updatedAt: new Date(now).toISOString(),
        }),
    });

    const sentBodies: any[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return { ok: true, status: 200, text: async () => '' } as any;
    };

    const res1 = await sendLivePipelineUpdate(redis as any, 'run-42', { nowMs: now, fetchImpl: mockFetch });
    assert.strictEqual(res1.sent, true);
    assert.strictEqual(redis.commands, 6, `Expected 6 Redis commands (5 reads + 1 SET), got ${redis.commands}`);
    assert.strictEqual(sentBodies.length, 1);
    assert.strictEqual(sentBodies[0].title, undefined, 'data-only payload must not include title');
    assert.strictEqual(sentBodies[0].body, undefined, 'data-only payload must not include body');
    assert.strictEqual(sentBodies[0].sound, undefined, 'data-only payload must not include sound');
    assert.strictEqual(sentBodies[0].priority, 'high');
    assert.strictEqual(sentBodies[0].data.type, 'pipeline_progress');

    // Warm cooldown hits 0 Redis commands
    redis.commands = 0;
    const res2 = await sendLivePipelineUpdate(redis as any, 'run-42', { nowMs: now + 5000, fetchImpl: mockFetch });
    assert.strictEqual(res2.sent, false);
    assert.strictEqual(res2.reason, 'warm_cooldown');
    assert.strictEqual(redis.commands, 0, 'warm cooldown must use 0 Redis commands');

    // Zero-token exits early with 5 reads and 0 writes
    clearWarmLiveNotifCache();
    const emptyRedis = new MockRedis();
    const res3 = await sendLivePipelineUpdate(emptyRedis as any, 'run-42', { nowMs: now, fetchImpl: mockFetch });
    assert.strictEqual(res3.sent, false);
    assert.strictEqual(res3.reason, 'no_push_token');
    assert.strictEqual(emptyRedis.commands, 5);

    // Terminal zero-Redis helper sends cancellation payload with 0 Redis commands
    await sendTerminalLiveUpdate('ExponentPushToken[test-token]', {
        runId: 'run-42', attempt: 1, status: 'failure', videoId: 'vid-42', videoTitle: 'Why AI Agents Are Changing Everything',
    }, mockFetch);
    assert.strictEqual(sentBodies[1].data.status, 'failure');
    assert.strictEqual(sentBodies[1].data.type, 'pipeline_progress');

    // 4. Single failed stage does NOT cancel Live Update while another stage is still running
    clearWarmLiveNotifCache();
    const partialRedis = new MockRedis();
    partialRedis.kv.set('push:token', 'ExponentPushToken[test-token]');
    partialRedis.hashes.set('pipeline:run:run-99:meta', {
        videoId: 'vid-99', videoTitle: 'Parallel Failure Test', attempt: '1', overallStatus: 'running',
    });
    partialRedis.hashes.set('pipeline:run:run-99:stages', {
        renderScenes: JSON.stringify({
            stageId: 'renderScenes', runId: 'run-99', attempt: 1, seq: 2,
            status: 'failure', measurability: 'direct', verifiedPct: 50,
            completedUnits: 2, totalUnits: 4, currentActivity: 'Scene 3 failed',
            heartbeatAt: new Date(now).toISOString(), staleAfterMs: 180_000, updatedAt: new Date(now).toISOString(),
        }),
        generateVoiceover: JSON.stringify({
            stageId: 'generateVoiceover', runId: 'run-99', attempt: 1, seq: 3,
            status: 'running', measurability: 'partial', verifiedPct: 50,
            completedUnits: 2, totalUnits: 4, currentActivity: 'Synthesizing track 3/4',
            heartbeatAt: new Date(now).toISOString(), staleAfterMs: 180_000, updatedAt: new Date(now).toISOString(),
        }),
    });
    const partialRes = await sendLivePipelineUpdate(partialRedis as any, 'run-99', { force: true, nowMs: now, fetchImpl: mockFetch });
    assert.strictEqual(partialRes.sent, true);
    assert.strictEqual(partialRes.payload?.status, 'running', 'Live Update must remain running while voiceover is active');
    assert.strictEqual(partialRes.payload?.stageId, 'generateVoiceover');
    assert.strictEqual(partialRes.payload?.stageLabel, 'Generate Voiceover');

    console.log('✅ All pipeline live update tests passed (Redis budget verified: <= 6 cmds/push, 0 on warm cooldown)');
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
