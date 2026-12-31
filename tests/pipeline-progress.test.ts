import assert from 'assert';
import {
    computeBoundedEstimateRatio,
    computePipelineProgress,
    computeStageWeights,
    computeTrimmedMedianMs,
    evaluateHeartbeat,
    formatProgressPct,
    interpolatePipelineSummary,
    resolveHybridPercentages,
} from '../website/lib/pipeline-progress';
import { classifyPipelineError } from '../shared/progress/error-classifier';
import { hashText, PipelineProgressTracker } from '../shared/progress/tracker';

// Minimal in-memory Redis mock supporting hash, list, kv, and Lua-like atomic guard
class InMemoryRedis {
    kv = new Map<string, string>();
    hashes = new Map<string, Map<string, string>>();
    lists = new Map<string, string[]>();

    async get(key: string) {
        return this.kv.get(key) ?? null;
    }
    async set(key: string, val: string) {
        this.kv.set(key, val);
        return 'OK';
    }
    async del(...keys: string[]) {
        let count = 0;
        for (const k of keys) {
            if (this.kv.delete(k) || this.hashes.delete(k) || this.lists.delete(k)) count++;
        }
        return count;
    }
    async expire() {
        return 1;
    }
    async hset(key: string, fieldOrObj: string | Record<string, string>, value?: string) {
        let h = this.hashes.get(key);
        if (!h) {
            h = new Map();
            this.hashes.set(key, h);
        }
        if (typeof fieldOrObj === 'string') {
            h.set(fieldOrObj, value ?? '');
        } else {
            for (const [k, v] of Object.entries(fieldOrObj)) h.set(k, v);
        }
        return 1;
    }
    async hget(key: string, field: string) {
        return this.hashes.get(key)?.get(field) ?? null;
    }
    async hgetall(key: string) {
        const h = this.hashes.get(key);
        if (!h) return {};
        const out: Record<string, string> = {};
        h.forEach((v, k) => (out[k] = v));
        return out;
    }
    async hdel(key: string, field: string) {
        return this.hashes.get(key)?.delete(field) ? 1 : 0;
    }
    async lpush(key: string, ...vals: string[]) {
        const list = this.lists.get(key) || [];
        list.unshift(...vals);
        this.lists.set(key, list);
        return list.length;
    }
    async rpush(key: string, ...vals: string[]) {
        const list = this.lists.get(key) || [];
        list.push(...vals);
        this.lists.set(key, list);
        return list.length;
    }
    async ltrim(key: string, start: number, stop: number) {
        const list = this.lists.get(key) || [];
        this.lists.set(key, list.slice(start, stop + 1));
        return 'OK';
    }
    async lrange(key: string, start: number, stop: number) {
        const list = this.lists.get(key) || [];
        return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
    }
    async eval(script: string, numKeys: number, ...args: string[]) {
        if (script.includes('unitRaw')) throw new Error('fallback');
        const hashKey = args[0];
        const field = args[1];
        const incoming = JSON.parse(args[2]);
        const h = this.hashes.get(hashKey) || new Map<string, string>();
        this.hashes.set(hashKey, h);
        const exRaw = h.get(field);
        if (exRaw) {
            const ex = JSON.parse(exRaw);
            if ((incoming.attempt ?? 0) < (ex.attempt ?? 0)) return 'STALE_ATTEMPT';
            if ((incoming.attempt ?? 0) === (ex.attempt ?? 0) && (incoming.seq ?? 0) <= (ex.seq ?? 0)) {
                return 'STALE_SEQ';
            }
            if ((incoming.verifiedPct ?? 0) < (ex.verifiedPct ?? 0)) {
                incoming.verifiedPct = ex.verifiedPct;
            }
            if ((incoming.completedUnits ?? 0) < (ex.completedUnits ?? 0)) {
                incoming.completedUnits = ex.completedUnits;
            }
            if (!incoming.startedAt && ex.startedAt) incoming.startedAt = ex.startedAt;
            if ((!incoming.youtubeId || incoming.youtubeId === '') && ex.youtubeId) incoming.youtubeId = ex.youtubeId;
            if ((!incoming.videoUrl || incoming.videoUrl === '') && ex.videoUrl) incoming.videoUrl = ex.videoUrl;
        }
        h.set(field, JSON.stringify(incoming));
        return 'OK';
    }
    multi() {
        const ops: Array<() => Promise<any>> = [];
        const self = this;
        const m = {
            set(k: string, v: string) { ops.push(() => self.set(k, v)); return m; },
            hset(k: string, f: any, v?: any) { ops.push(() => self.hset(k, f, v)); return m; },
            expire() { return m; },
            del(...ks: string[]) { ops.push(() => self.del(...ks)); return m; },
            async exec() { return Promise.all(ops.map(fn => fn())); },
        };
        return m;
    }
    async quit() { return 'OK'; }
    disconnect() {}
}

async function testBoundedEstimateAndStaleFreeze() {
    console.log('🧪 Test 1: Bounded estimation curve & stale heartbeat freeze...');
    assert.strictEqual(computeBoundedEstimateRatio(0, 60_000), 0);
    const mid = computeBoundedEstimateRatio(30_000, 60_000);
    assert(mid > 0.45 && mid < 0.70, `Expected mid ratio in (0.45, 0.70), got ${mid}`);
    const overdue = computeBoundedEstimateRatio(600_000, 60_000);
    assert(overdue <= 0.92 && overdue >= 0.90, `Overdue ratio must hold at <= 0.92 ceiling, got ${overdue}`);

    const start = '2026-01-01T00:00:00.000Z';
    const beatAt40s = '2026-01-01T00:00:40.000Z';
    const nowAt40s = new Date(beatAt40s).getTime();
    const hbAlive = evaluateHeartbeat(beatAt40s, 90_000, 'running', nowAt40s);
    assert.strictEqual(hbAlive.state, 'alive');

    const resAlive = resolveHybridPercentages({
        status: 'running',
        measurability: 'opaque',
        verifiedPct: 10,
        activeUnitBasePct: 10,
        activeUnitSpanPct: 88,
        phaseStartedAt: start,
        expectedPhaseDurationMs: 60_000,
        heartbeat: hbAlive,
        nowMs: nowAt40s,
    });
    assert(resAlive.estimatedPct > 0 && resAlive.displayPct < 100);

    // At t = 200s (heartbeat last seen at 40s, staleAfter = 90s): state becomes stale and estimate freezes at t=40s
    const nowAt200s = new Date('2026-01-01T00:03:20.000Z').getTime();
    const hbStale = evaluateHeartbeat(beatAt40s, 90_000, 'running', nowAt200s);
    assert.strictEqual(hbStale.state, 'stale');

    const resStale = resolveHybridPercentages({
        status: 'running',
        measurability: 'opaque',
        verifiedPct: 10,
        activeUnitBasePct: 10,
        activeUnitSpanPct: 88,
        phaseStartedAt: start,
        expectedPhaseDurationMs: 60_000,
        heartbeat: hbStale,
        nowMs: nowAt200s,
    });
    assert.strictEqual(resStale.displayPct, resAlive.displayPct, 'Stale worker must freeze estimate at lastBeatAt');
}

async function testHistoricalDurationRecalibration() {
    console.log('🧪 Test 2: Historical duration recalibration trims outliers...');
    const redis = new InMemoryRedis();
    const tracker = new PipelineProgressTracker({ redis: redis as any, runId: 'run-hist', attempt: 1 });
    // Samples include one extreme 900s outlier and one 1s outlier
    for (const ms of [1_000, 42_000, 45_000, 46_000, 48_000, 50_000, 900_000]) {
        await tracker.recordDurationMetric('generateScript:ai', ms);
    }
    const expected = await tracker.getExpectedDurationMs('generateScript:ai', 30_000);
    assert.strictEqual(expected, 46_000);
    assert.strictEqual(computeTrimmedMedianMs([], 25_000), 25_000);
}

async function testPrefixLockedMonotonicWeights() {
    console.log('🧪 Test 3: Prefix-locked DAG weights prevent backward jumps...');
    const prior = computeStageWeights({ sceneCount: 7, shortsCount: 3, sceneRenderMethod: 'ai', voiceoverProvider: 'f5' });
    const actualHeavy = computeStageWeights({ sceneCount: 14, shortsCount: 5, sceneRenderMethod: 'ai', voiceoverProvider: 'f5' });
    const sumPrior = Object.values(prior).reduce((a, b) => a + b, 0);
    const sumActual = Object.values(actualHeavy).reduce((a, b) => a + b, 0);
    assert(Math.abs(sumPrior - 100) < 0.01);
    assert(Math.abs(sumActual - 100) < 0.01);
    assert.strictEqual(prior.populateIdeas + prior.generateScript, 10);
    assert.strictEqual(actualHeavy.populateIdeas + actualHeavy.generateScript, 10);
}

async function testDependencyBlockingAndNonBlockingThumbnail() {
    console.log('🧪 Test 4: Dependency blocking & non-blocking thumbnail failure...');
    const now = Date.now();
    const beat = new Date(now).toISOString();

    // Case A: renderScenes failed midway -> assembleLongForm & uploadYoutube are blocked, overall cannot be 100%
    const failedRender = computePipelineProgress({
        runId: 'r1',
        attempt: 1,
        videoId: 'v1',
        videoTitle: 'Test',
        overallStatusRaw: 'failure',
        expectedScenes: 10,
        expectedShorts: 2,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r1', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r1', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r1', attempt: 1, seq: 3, status: 'failure', measurability: 'direct', verifiedPct: 60, completedUnits: 6, totalUnits: 10, currentActivity: 'Failed at scene 7', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat, error: { message: 'Puppeteer crash', retryable: true, attempt: 1 } },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r1', attempt: 1, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 10, totalUnits: 10, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(failedRender.stages.assembleLongForm.status, 'blocked');
    assert.strictEqual(failedRender.stages.uploadYoutube.status, 'blocked');
    assert.strictEqual(failedRender.stages.renderScenes.verifiedPct, 60);
    assert(failedRender.overall.displayPct < 100);
    assert.strictEqual(failedRender.overallStatus, 'failure');

    // Case B: Thumbnail failed, uploadYoutube succeeded -> partial_failure, never 100%
    const thumbFail = computePipelineProgress({
        runId: 'r2',
        attempt: 1,
        videoId: 'v2',
        videoTitle: 'Thumb Fail Test',
        overallStatusRaw: 'success',
        expectedScenes: 7,
        expectedShorts: 0,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r2', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r2', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r2', attempt: 1, seq: 3, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r2', attempt: 1, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            assembleLongForm: { stageId: 'assembleLongForm', runId: 'r2', attempt: 1, seq: 5, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 5, totalUnits: 5, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateThumbnail: { stageId: 'generateThumbnail', runId: 'r2', attempt: 1, seq: 6, status: 'failure', measurability: 'partial', verifiedPct: 45, completedUnits: 2, totalUnits: 6, currentActivity: 'Failed', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            uploadYoutube: { stageId: 'uploadYoutube', runId: 'r2', attempt: 1, seq: 7, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 4, totalUnits: 4, currentActivity: 'Uploaded', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(thumbFail.overallStatus, 'partial_failure');
    assert(thumbFail.overall.displayPct < 100 && thumbFail.overall.displayPct > 90);
}

async function testAtomicGuardsAndCheckpoints() {
    console.log('🧪 Test 5: Concurrent runs, stale attempt/seq rejection, & checkpoint validation...');
    const redis = new InMemoryRedis();
    const run1Attempt2 = new PipelineProgressTracker({ redis: redis as any, runId: 'run-100', attempt: 2 });
    const run1Attempt1 = new PipelineProgressTracker({ redis: redis as any, runId: 'run-100', attempt: 1 });
    const run2 = new PipelineProgressTracker({ redis: redis as any, runId: 'run-200', attempt: 1 });

    await run1Attempt2.initRun({ videoId: 'vid-100', videoTitle: 'Run 100' });
    await run1Attempt2.updateStage('renderScenes', {
        status: 'running',
        measurability: 'direct',
        verifiedPct: 70,
        completedUnits: 7,
        totalUnits: 10,
        currentActivity: 'Attempt 2 scene 8',
    }, { force: true });

    // Stale attempt 1 tries to overwrite verifiedPct back to 20%
    await run1Attempt1.updateStage('renderScenes', {
        status: 'failure',
        measurability: 'direct',
        verifiedPct: 20,
        completedUnits: 2,
        totalUnits: 10,
        currentActivity: 'Stale attempt 1 failure',
    }, { force: true });

    const stored = await run1Attempt2.getStageRecord('renderScenes');
    assert.strictEqual(stored?.attempt, 2);
    assert.strictEqual(stored?.verifiedPct, 70);
    assert.strictEqual(stored?.status, 'running');

    // Concurrent run-200 stays completely isolated from run-100
    await run2.updateStage('renderScenes', {
        status: 'running',
        measurability: 'direct',
        verifiedPct: 10,
        completedUnits: 1,
        totalUnits: 5,
        currentActivity: 'Run 200 scene 2',
    }, { force: true });

    const storedRun1Again = await run1Attempt2.getStageRecord('renderScenes');
    const storedRun2 = await run2.getStageRecord('renderScenes');
    assert.strictEqual(storedRun1Again?.verifiedPct, 70);
    assert.strictEqual(storedRun2?.verifiedPct, 10);

    // Checkpoint hash validation
    const text = 'Quantum bits can exist in superposition.';
    await run1Attempt2.saveCheckpoint('generateVoiceover', 'vo-0', {
        url: 'https://cdn/vo-0.wav',
        provider: 'gemini',
        textHash: hashText(text),
    });
    const cp = await run1Attempt2.getCheckpoint('generateVoiceover', 'vo-0');
    assert.strictEqual(cp?.textHash, hashText(text));
    assert.notStrictEqual(cp?.textHash, hashText('Edited narration text'), 'Changed narration must invalidate checkpoint match');
}

async function testErrorClassificationAndIndeterminate() {
    console.log('🧪 Test 6: Error classification & unpredictable stage behavior...');
    assert.strictEqual(classifyPipelineError(new Error('HTTP 429 Resource Exhausted')).retryable, true);
    assert.strictEqual(classifyPipelineError(new Error('ETIMEDOUT socket hang up')).retryable, true);
    assert.strictEqual(classifyPipelineError(new Error('Missing required: SCRIPT_DATA env var')).retryable, false);
    assert.strictEqual(classifyPipelineError({ status: 401, message: 'Unauthorized' }).retryable, false);

    const now = Date.now();
    const beat = new Date(now).toISOString();
    const unpred = computePipelineProgress({
        runId: 'r-unpred',
        attempt: 1,
        videoId: 'v-unpred',
        videoTitle: 'Unpredictable Test',
        overallStatusRaw: 'running',
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-unpred', attempt: 1, seq: 1, status: 'running', measurability: 'unpredictable', verifiedPct: 0, activeUnitBasePct: 0, activeUnitSpanPct: 100, phaseStartedAt: beat, expectedPhaseDurationMs: 10_000, completedUnits: 0, totalUnits: 1, currentActivity: 'Checking queue...', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now + 5000,
    });
    assert.strictEqual(unpred.stages.populateIdeas.estimatedPct, 0, 'Unpredictable stage must not invent percentage estimates');
}

async function testSkippedDownstreamAndLinkShortsGuard() {
    console.log('🧪 Test 7: Downstream skipped stages keep weight, linkShorts holds <100%, and initRun clears stale links...');
    const now = Date.now();
    const beat = new Date(now).toISOString();

    // Case A: Attempt 1 failed at 6/7 renderScenes; GitHub Actions marked assembleLongForm & uploadYoutube 'skipped'
    const attempt1Fail = computePipelineProgress({
        runId: 'r-skip',
        attempt: 1,
        videoId: 'v-skip',
        videoTitle: 'Skip Test',
        overallStatusRaw: 'failure',
        expectedScenes: 7,
        expectedShorts: 3,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-skip', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-skip', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r-skip', attempt: 1, seq: 3, status: 'failure', measurability: 'direct', verifiedPct: 85.71, completedUnits: 6, totalUnits: 7, currentActivity: 'Failed at scene 7', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-skip', attempt: 1, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateThumbnail: { stageId: 'generateThumbnail', runId: 'r-skip', attempt: 1, seq: 5, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            assembleLongForm: { stageId: 'assembleLongForm', runId: 'r-skip', attempt: 1, seq: 6, status: 'skipped', measurability: 'partial', verifiedPct: 0, completedUnits: 0, totalUnits: 5, currentActivity: 'Skipped', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            uploadYoutube: { stageId: 'uploadYoutube', runId: 'r-skip', attempt: 1, seq: 7, status: 'skipped', measurability: 'direct', verifiedPct: 0, completedUnits: 0, totalUnits: 4, currentActivity: 'Skipped', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            shortsProcessing: { stageId: 'shortsProcessing', runId: 'r-skip', attempt: 1, seq: 8, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 3, totalUnits: 3, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(attempt1Fail.stages.assembleLongForm.status, 'blocked');
    assert.strictEqual(attempt1Fail.stages.uploadYoutube.status, 'blocked');
    assert(attempt1Fail.stages.assembleLongForm.weightPct > 8, 'Blocked/skipped assembly must keep non-zero weight');
    assert(attempt1Fail.stages.uploadYoutube.weightPct > 5, 'Blocked/skipped upload must keep non-zero weight');
    assert(attempt1Fail.overall.displayPct < 82, `Overall must reflect missing assembly+upload, got ${attempt1Fail.overall.displayPct}`);

    // Case B: Render finished while assemble & upload are still pending/stale-skipped -> never 100%, never drops when assemble starts
    const renderDoneBeforeAssemble = computePipelineProgress({
        runId: 'r-skip',
        attempt: 2,
        videoId: 'v-skip',
        videoTitle: 'Skip Test',
        overallStatusRaw: 'running',
        expectedScenes: 7,
        expectedShorts: 3,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-skip', attempt: 2, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-skip', attempt: 2, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r-skip', attempt: 2, seq: 3, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-skip', attempt: 2, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateThumbnail: { stageId: 'generateThumbnail', runId: 'r-skip', attempt: 2, seq: 5, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            assembleLongForm: { stageId: 'assembleLongForm', runId: 'r-skip', attempt: 1, seq: 6, status: 'skipped', measurability: 'partial', verifiedPct: 0, completedUnits: 0, totalUnits: 5, currentActivity: 'Skipped', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            uploadYoutube: { stageId: 'uploadYoutube', runId: 'r-skip', attempt: 1, seq: 7, status: 'skipped', measurability: 'direct', verifiedPct: 0, completedUnits: 0, totalUnits: 4, currentActivity: 'Skipped', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            shortsProcessing: { stageId: 'shortsProcessing', runId: 'r-skip', attempt: 2, seq: 8, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 3, totalUnits: 3, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(renderDoneBeforeAssemble.stages.assembleLongForm.status, 'pending');
    assert.strictEqual(renderDoneBeforeAssemble.stages.uploadYoutube.status, 'pending');
    assert(renderDoneBeforeAssemble.overall.displayPct < 85, `Overall must not jump to 100% before assembly/upload, got ${renderDoneBeforeAssemble.overall.displayPct}`);

    const assembleStarted = computePipelineProgress({
        runId: 'r-skip',
        attempt: 2,
        videoId: 'v-skip',
        videoTitle: 'Skip Test',
        overallStatusRaw: 'running',
        expectedScenes: 7,
        expectedShorts: 3,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-skip', attempt: 2, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-skip', attempt: 2, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r-skip', attempt: 2, seq: 3, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-skip', attempt: 2, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateThumbnail: { stageId: 'generateThumbnail', runId: 'r-skip', attempt: 2, seq: 5, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            assembleLongForm: { stageId: 'assembleLongForm', runId: 'r-skip', attempt: 2, seq: 9, status: 'running', measurability: 'partial', verifiedPct: 0, completedUnits: 0, totalUnits: 5, currentActivity: 'Preparing assembly...', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            uploadYoutube: { stageId: 'uploadYoutube', runId: 'r-skip', attempt: 1, seq: 7, status: 'skipped', measurability: 'direct', verifiedPct: 0, completedUnits: 0, totalUnits: 4, currentActivity: 'Skipped', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            shortsProcessing: { stageId: 'shortsProcessing', runId: 'r-skip', attempt: 2, seq: 8, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 3, totalUnits: 3, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert(assembleStarted.overall.displayPct >= renderDoneBeforeAssemble.overall.displayPct, 'Starting assembly must never drop overall % backward');

    // Case C: linkShorts still running holds overall at <= 99% instead of 100%
    const linkingRunning = computePipelineProgress({
        runId: 'r-link',
        attempt: 1,
        videoId: 'v-link',
        videoTitle: 'Link Test',
        overallStatusRaw: 'running',
        expectedScenes: 7,
        expectedShorts: 2,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-link', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-link', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r-link', attempt: 1, seq: 3, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-link', attempt: 1, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateThumbnail: { stageId: 'generateThumbnail', runId: 'r-link', attempt: 1, seq: 5, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            assembleLongForm: { stageId: 'assembleLongForm', runId: 'r-link', attempt: 1, seq: 6, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 5, totalUnits: 5, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            uploadYoutube: { stageId: 'uploadYoutube', runId: 'r-link', attempt: 1, seq: 7, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 4, totalUnits: 4, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            shortsProcessing: { stageId: 'shortsProcessing', runId: 'r-link', attempt: 1, seq: 8, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 2, totalUnits: 2, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            linkShorts: { stageId: 'linkShorts', runId: 'r-link', attempt: 1, seq: 9, status: 'running', measurability: 'direct', verifiedPct: 50, completedUnits: 1, totalUnits: 2, currentActivity: 'Linking Short #2...', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(linkingRunning.overallStatus, 'running');
    assert(linkingRunning.overall.displayPct < 100, 'Overall must remain < 100% while linkShorts is still running');

    // Case D: initRun wipes stale pipeline:status:metadata videoUrl/youtubeId from prior runs
    const redis = new InMemoryRedis();
    await redis.hset('pipeline:status:metadata', {
        runId: 'old-run',
        videoId: 'old-vid',
        videoUrl: 'https://cdn/old-master.mp4',
        youtubeId: 'old-yt-id',
        thumbnailUrl: 'https://cdn/old-thumb.jpg',
    });
    const newRun = new PipelineProgressTracker({ redis: redis as any, runId: 'new-run', attempt: 1 });
    await newRun.initRun({ videoId: 'pending...', videoTitle: 'Daily Video Pipeline' });
    const cleanedMeta = await redis.hgetall('pipeline:status:metadata');
    assert.strictEqual(cleanedMeta.videoUrl, undefined, 'initRun must clear stale videoUrl');
    assert.strictEqual(cleanedMeta.youtubeId, undefined, 'initRun must clear stale youtubeId');
    assert.strictEqual(cleanedMeta.thumbnailUrl, undefined, 'initRun must clear stale thumbnailUrl');
}

async function testRunningBeatsFailureRule() {
    console.log('🧪 Test 8: Overall stays running while any stage or short is still running...');
    const now = Date.now();
    const beat = new Date(now).toISOString();

    // Case A: renderScenes failed while generateVoiceover is still running -> overallStatus MUST be 'running'
    const partialActive = computePipelineProgress({
        runId: 'r-partial-active',
        attempt: 1,
        videoId: 'v-partial-active',
        videoTitle: 'Partial Active Test',
        overallStatusRaw: 'failure', // even if stale raw flag says failure
        expectedScenes: 7,
        expectedShorts: 2,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-partial-active', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-partial-active', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r-partial-active', attempt: 1, seq: 3, status: 'failure', measurability: 'direct', verifiedPct: 40, completedUnits: 3, totalUnits: 7, currentActivity: 'Scene 4 failed', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-partial-active', attempt: 1, seq: 4, status: 'running', measurability: 'partial', verifiedPct: 50, completedUnits: 3, totalUnits: 7, currentActivity: 'Synthesizing scene 4', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(partialActive.overallStatus, 'running');
    assert.strictEqual(partialActive.overall.failedStages, 1);
    assert.strictEqual(partialActive.overall.runningStages, 1);

    // Case B: shortsProcessing marked 'failure' while Short #2 is still running -> stays running!
    const shortStillRunning = computePipelineProgress({
        runId: 'r-short-active',
        attempt: 1,
        videoId: 'v-short-active',
        videoTitle: 'Short Active Test',
        overallStatusRaw: 'failure',
        expectedScenes: 7,
        expectedShorts: 2,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-short-active', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-short-active', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r-short-active', attempt: 1, seq: 3, status: 'failure', measurability: 'direct', verifiedPct: 50, completedUnits: 3, totalUnits: 7, currentActivity: 'Failed', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-short-active', attempt: 1, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateThumbnail: { stageId: 'generateThumbnail', runId: 'r-short-active', attempt: 1, seq: 5, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            shortsProcessing: { stageId: 'shortsProcessing', runId: 'r-short-active', attempt: 1, seq: 6, status: 'failure', measurability: 'direct', verifiedPct: 20, completedUnits: 0, totalUnits: 2, currentActivity: 'Short 1 failed', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        shorts: [
            { shortIndex: 0, shortId: 's-0', status: 'failure', verifiedPct: 20, currentActivity: 'Failed', error: 'Boom' },
            { shortIndex: 1, shortId: 's-1', status: 'running', verifiedPct: 60, currentActivity: 'Assembling short 2' },
        ],
        nowMs: now,
    });
    assert.strictEqual(shortStillRunning.stages.shortsProcessing.status, 'running');
    assert.strictEqual(shortStillRunning.overallStatus, 'running');

    // Case C: at least one failed and nothing running or pending -> overallStatus MUST be 'failure'
    const allStoppedFailed = computePipelineProgress({
        runId: 'r-all-stopped',
        attempt: 1,
        videoId: 'v-all-stopped',
        videoTitle: 'All Stopped Test',
        overallStatusRaw: 'running',
        expectedScenes: 7,
        expectedShorts: 1,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-all-stopped', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateScript: { stageId: 'generateScript', runId: 'r-all-stopped', attempt: 1, seq: 2, status: 'success', measurability: 'opaque', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            renderScenes: { stageId: 'renderScenes', runId: 'r-all-stopped', attempt: 1, seq: 3, status: 'failure', measurability: 'direct', verifiedPct: 50, completedUnits: 3, totalUnits: 7, currentActivity: 'Failed', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateVoiceover: { stageId: 'generateVoiceover', runId: 'r-all-stopped', attempt: 1, seq: 4, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 7, totalUnits: 7, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            generateThumbnail: { stageId: 'generateThumbnail', runId: 'r-all-stopped', attempt: 1, seq: 5, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
            shortsProcessing: { stageId: 'shortsProcessing', runId: 'r-all-stopped', attempt: 1, seq: 6, status: 'success', measurability: 'direct', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: beat, staleAfterMs: 90_000, updatedAt: beat },
        },
        nowMs: now,
    });
    assert.strictEqual(allStoppedFailed.overall.runningStages, 0);
    assert.strictEqual(allStoppedFailed.overall.pendingStages, 0);
    assert.strictEqual(allStoppedFailed.overallStatus, 'failure');
}

async function testClientInterpolationAndFormatting() {
    console.log('🧪 Test 9: Client-side 1s interpolation advances smoothly and freezes on stale heartbeat...');
    const t0 = Date.now();
    const startIso = new Date(t0).toISOString();
    const base = computePipelineProgress({
        runId: 'r-interp',
        attempt: 1,
        videoId: 'v-interp',
        videoTitle: 'Smooth Interp',
        overallStatusRaw: 'running',
        expectedScenes: 7,
        expectedShorts: 2,
        stageRecords: {
            populateIdeas: { stageId: 'populateIdeas', runId: 'r-interp', attempt: 1, seq: 1, status: 'success', measurability: 'partial', verifiedPct: 100, completedUnits: 1, totalUnits: 1, currentActivity: 'Done', heartbeatAt: startIso, staleAfterMs: 60_000, updatedAt: startIso },
            generateScript: { stageId: 'generateScript', runId: 'r-interp', attempt: 1, seq: 2, status: 'running', measurability: 'opaque', verifiedPct: 10, activeUnitBasePct: 10, activeUnitSpanPct: 88, phaseStartedAt: startIso, expectedPhaseDurationMs: 45_000, completedUnits: 0, totalUnits: 1, currentActivity: 'Generating...', heartbeatAt: startIso, staleAfterMs: 60_000, updatedAt: startIso },
        },
        nowMs: t0,
    });
    assert.strictEqual(base.stages.generateScript.phaseStartedAt, startIso);
    assert.strictEqual(base.stages.generateScript.expectedPhaseDurationMs, 45_000);

    const at5s = interpolatePipelineSummary(base, t0 + 5_000);
    const at20s = interpolatePipelineSummary(base, t0 + 20_000);
    assert(at5s.stages.generateScript.displayPct > base.stages.generateScript.displayPct, 'Interpolated stage % must rise at +5s');
    assert(at20s.stages.generateScript.displayPct > at5s.stages.generateScript.displayPct, 'Interpolated stage % must rise at +20s');
    assert(at20s.overall.displayPct > base.overall.displayPct, 'Interpolated overall % must rise smoothly');
    assert(at20s.overall.displayPct < 100, 'Interpolated overall % must never hit 100%');

    // Beyond staleAfterMs (60s) with no fresh heartbeat, interpolation must freeze
    const at90s = interpolatePipelineSummary(base, t0 + 90_000);
    const at180s = interpolatePipelineSummary(base, t0 + 180_000);
    assert.strictEqual(at90s.stages.generateScript.heartbeat.state, 'stale');
    assert.strictEqual(at180s.stages.generateScript.displayPct, at90s.stages.generateScript.displayPct, 'Stale heartbeat must freeze client interpolation');

    assert.strictEqual(formatProgressPct(42.34, true), '42.3%');
    assert.strictEqual(formatProgressPct(42.34, false), '42%');
    assert.strictEqual(formatProgressPct(0, true), '0%');
    assert.strictEqual(formatProgressPct(100, true), '100%');
}

async function testParallelStageUnitMergesAndVoiceFirstOrder() {
    console.log('🧪 Test 10: Parallel matrix unit merges, monotonic pct, and voice-first stage order...');
    const { VISIBLE_STAGE_IDS } = await import('../shared/progress/types');
    assert(
        VISIBLE_STAGE_IDS.indexOf('generateVoiceover') < VISIBLE_STAGE_IDS.indexOf('renderScenes'),
        'generateVoiceover must precede renderScenes in VISIBLE_STAGE_IDS'
    );

    const redis = new InMemoryRedis() as any;
    const tracker = new PipelineProgressTracker({ redis, runId: 'run-matrix', attempt: 1 });

    await tracker.updateStageUnit('renderScenes', 4, {
        index: 0, id: 'scene-1', status: 'running', phase: 'frames', verifiedPct: 60,
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    await tracker.updateStageUnit('renderScenes', 4, {
        index: 2, id: 'scene-3', status: 'success', phase: 'complete', verifiedPct: 100, url: 'https://cdn/s3.mp4',
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    // Regression attempt for scene-1 (60 -> 20) must be clamped up to 60
    await tracker.updateStageUnit('renderScenes', 4, {
        index: 0, id: 'scene-1', status: 'running', phase: 'render_prep', verifiedPct: 20,
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });

    const mid = await tracker.getStageRecord('renderScenes');
    assert.ok(mid, 'stage record must exist');
    assert.strictEqual(mid!.status, 'running');
    assert.strictEqual(mid!.completedUnits, 1);
    assert.strictEqual(mid!.totalUnits, 4);
    assert.strictEqual(mid!.verifiedPct, 40); // (60 + 100) / 4
    assert.deepStrictEqual(mid!.units?.map(u => u.index), [0, 2]);
    assert.strictEqual(mid!.units?.[0].verifiedPct, 60);

    // Collector marks success; a late sibling unit write must not regress it back to running
    await tracker.updateStage('renderScenes', {
        status: 'success', measurability: 'direct', verifiedPct: 100,
        completedUnits: 4, totalUnits: 4, currentPhase: 'complete', currentActivity: 'Done',
    }, { force: true });
    await tracker.updateStageUnit('renderScenes', 4, {
        index: 1, id: 'scene-2', status: 'running', phase: 'encode', verifiedPct: 80,
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });

    const after = await tracker.getStageRecord('renderScenes');
    assert.strictEqual(after!.status, 'success');
    assert.strictEqual(after!.verifiedPct, 100);

    // One failed unit MUST NOT mark stage 'failure' while any sibling unit is still running
    const tracker2 = new PipelineProgressTracker({ redis, runId: 'run-matrix-fail', attempt: 1 });
    await tracker2.updateStageUnit('renderScenes', 2, {
        index: 1, id: 'scene-2', status: 'running', phase: 'ai_html', verifiedPct: 10,
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    await tracker2.updateStageUnit('renderScenes', 2, {
        index: 0, id: 'scene-1', status: 'failure', phase: 'failed', verifiedPct: 0, error: 'timeout',
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    const whileSiblingRunning = await tracker2.getStageRecord('renderScenes');
    assert.strictEqual(whileSiblingRunning!.status, 'running', 'Stage must stay running while sibling unit runs');
    assert.ok(whileSiblingRunning!.currentActivity.includes('1 failed'));

    await tracker2.updateStageUnit('renderScenes', 2, {
        index: 1, id: 'scene-2', status: 'success', phase: 'complete', verifiedPct: 100, url: 'https://cdn/s2.mp4',
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    const afterAllStopped = await tracker2.getStageRecord('renderScenes');
    assert.strictEqual(afterAllStopped!.status, 'failure', 'Stage flips to failure once no unit is running');

    // Rerunning on a higher attempt must preserve completed sibling units (never reset 1/2 back to 0/2)
    const tracker2Retry = new PipelineProgressTracker({ redis, runId: 'run-matrix-fail', attempt: 2 });
    await tracker2Retry.updateStageUnit('renderScenes', 2, {
        index: 0, id: 'scene-1', status: 'running', phase: 'ai_html', verifiedPct: 10,
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    const onRetry = await tracker2Retry.getStageRecord('renderScenes');
    assert.strictEqual(onRetry!.attempt, 2);
    assert.strictEqual(onRetry!.status, 'running');
    assert.strictEqual(onRetry!.completedUnits, 1, 'Completed sibling unit must survive rerun attempt bump');
    assert.strictEqual(onRetry!.verifiedPct, 55, 'Verified pct must keep completed sibling (100+10)/2');

    // Startup race: scene #0 failing before #1/#2/#3 report must keep stage 'running'
    const trackerStartup = new PipelineProgressTracker({ redis, runId: 'run-startup-race', attempt: 1 });
    await trackerStartup.updateStageUnit('renderScenes', 4, {
        index: 0, id: 'scene-1', status: 'failure', phase: 'failed', verifiedPct: 0, error: 'fast fail',
    }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    assert.strictEqual((await trackerStartup.getStageRecord('renderScenes'))!.status, 'running', 'Unreported siblings must keep stage running');

    // Old-worker rerun recovery: raw=2.5% (0/4) while Redis scene_urls has [0,2,3] -> 3/4 & 77.5%
    const nowIso = new Date().toISOString();
    const recovered = computePipelineProgress({
        runId: 'run-old-worker',
        attempt: 9,
        videoId: 'vid-old',
        videoTitle: 'Old Worker Rerun',
        overallStatusRaw: 'running',
        expectedScenes: 4,
        expectedShorts: 2,
        stageRecords: {
            renderScenes: {
                stageId: 'renderScenes', runId: 'run-old-worker', attempt: 9, seq: 1,
                status: 'running', measurability: 'direct', verifiedPct: 2.5,
                completedUnits: 0, totalUnits: 4, currentActivity: 'Scenes 0/4 done (3%)',
                units: [{ index: 1, id: 'scene-2', status: 'running', phase: 'ai_html', verifiedPct: 10 }],
                heartbeatAt: nowIso, staleAfterMs: 180_000, updatedAt: nowIso,
            },
        },
        completedUnitIndices: { renderScenes: [0, 2, 3] },
    });
    assert.strictEqual(recovered.stages.renderScenes.completedUnits, 3);
    assert.strictEqual(recovered.stages.renderScenes.totalUnits, 4);
    assert.strictEqual(recovered.stages.renderScenes.verifiedPct, 77.5);
    assert.strictEqual(recovered.stages.renderScenes.currentActivity, 'Scenes 3/4 done (78%)');

    // Regression: failed units holding partial % must contribute 0% (3/8 done + 5 failed != 60%).
    const trackerInflate = new PipelineProgressTracker({ redis, runId: 'run-no-inflate', attempt: 1 });
    for (const idx of [0, 1, 2]) {
        await trackerInflate.updateStageUnit('renderScenes', 8, {
            index: idx, id: `scene-${idx + 1}`, status: 'success', phase: 'complete', verifiedPct: 100, url: `https://cdn/s${idx}.mp4`,
        }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    }
    for (const [idx, peak] of [[3, 10], [4, 30], [5, 75], [6, 50], [7, 15]] as const) {
        await trackerInflate.updateStageUnit('renderScenes', 8, {
            index: idx, id: `scene-${idx + 1}`, status: 'running', phase: 'frames', verifiedPct: peak,
        }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
        await trackerInflate.updateStageUnit('renderScenes', 8, {
            index: idx, id: `scene-${idx + 1}`, status: 'failure', phase: 'failed', verifiedPct: 0, error: '503',
        }, { activityPrefix: 'Scenes', provider: 'ai', force: true });
    }
    const afterFails = await trackerInflate.getStageRecord('renderScenes');
    assert.strictEqual(afterFails!.status, 'failure');
    assert.strictEqual(afterFails!.completedUnits, 3);
    assert.strictEqual(afterFails!.verifiedPct, 37.5, 'Failed units must drop back to 0%, never inflate 3/8 to 60%');

    // Aggregator also corrects already-inflated raw Redis records (e.g. 7/8 done + 1 failed holding 76% -> 87.5%, not 97%).
    const deflated = computePipelineProgress({
        runId: 'run-deflate',
        attempt: 4,
        videoId: 'vid-deflate',
        videoTitle: 'Deflate Old Record',
        overallStatusRaw: 'failure',
        expectedScenes: 8,
        expectedShorts: 2,
        stageRecords: {
            renderScenes: {
                stageId: 'renderScenes', runId: 'run-deflate', attempt: 4, seq: 9,
                status: 'failure', measurability: 'direct', verifiedPct: 97,
                completedUnits: 7, totalUnits: 8, currentActivity: 'Scenes 7/8 done, 1 failed',
                units: [
                    ...[0, 1, 2, 3, 4, 5, 6].map(i => ({ index: i, id: `scene-${i + 1}`, status: 'success' as const, phase: 'complete', verifiedPct: 100 })),
                    { index: 7, id: 'scene-8', status: 'failure' as const, phase: 'failed', verifiedPct: 76 },
                ],
                heartbeatAt: nowIso, staleAfterMs: 180_000, updatedAt: nowIso,
            },
        },
    });
    assert.strictEqual(deflated.stages.renderScenes.verifiedPct, 87.5);
    assert.strictEqual(deflated.stages.renderScenes.displayPct, 87.5);
}

async function main() {
    await testBoundedEstimateAndStaleFreeze();
    await testHistoricalDurationRecalibration();
    await testPrefixLockedMonotonicWeights();
    await testDependencyBlockingAndNonBlockingThumbnail();
    await testAtomicGuardsAndCheckpoints();
    await testErrorClassificationAndIndeterminate();
    await testSkippedDownstreamAndLinkShortsGuard();
    await testRunningBeatsFailureRule();
    await testClientInterpolationAndFormatting();
    await testParallelStageUnitMergesAndVoiceFirstOrder();
    console.log('\n🎉 ALL PIPELINE PROGRESS ENGINE & RELIABILITY TESTS PASSED!');
}

main().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
