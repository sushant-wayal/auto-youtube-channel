import assert from 'assert';
import Module from 'module';
import path from 'path';

let mockRedisData: {
    overall: string | null;
    metadata: Record<string, string>;
    jobs: Record<string, string>;
    shouldThrow?: boolean;
} = {
    overall: null,
    metadata: {},
    jobs: {},
};
let redisInstances = 0;
let redisGetCalls = 0;

class MockRedis {
    status = 'ready';
    constructor() {
        redisInstances++;
    }
    on() {}
    async get(key: string) {
        redisGetCalls++;
        if (mockRedisData.shouldThrow) throw new Error('Redis unavailable');
        if (key === 'pipeline:status:overall') return mockRedisData.overall;
        return null;
    }
    async hgetall(key: string) {
        if (key === 'pipeline:status:metadata') return mockRedisData.metadata;
        if (key === 'pipeline:status:jobs') return mockRedisData.jobs;
        return {};
    }
    async lrange() {
        return [];
    }
    async hset() {
        return 1;
    }
    async del() {
        return 1;
    }
    async quit() {
        return 'OK';
    }
}

const origLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'ioredis') return MockRedis;
    if (request === 'next/server') {
        return {
            NextRequest: class {},
            NextResponse: {
                json(body: unknown, init?: { status?: number; headers?: Record<string, string> }) {
                    return {
                        body,
                        status: init?.status ?? 200,
                        headers: new Headers(init?.headers),
                    };
                },
            },
        };
    }
    if (request.startsWith('@/')) {
        const resolved = path.resolve(__dirname, '../website', request.slice(2));
        return origLoad.call(this, resolved, parent, isMain);
    }
    return origLoad.call(this, request, parent, isMain);
};

async function runTests() {
    process.env.REDIS_URL = 'redis://localhost:6379';
    let fakeNow = 1_700_000_000_000;
    const realDateNow = Date.now;
    Date.now = () => fakeNow;

    try {
        const { GET } = await import('../website/app/api/pipeline-status/route');

        // 1. Empty state still sets Cache-Control: no-store
        mockRedisData = { overall: null, metadata: {}, jobs: {} };
        const emptyRes: any = await GET();
        assert.strictEqual(emptyRes.headers.get('cache-control'), 'no-store');
        assert.deepStrictEqual(emptyRes.body, { ok: true, status: null });

        // 1b. Repeat poll within idle TTL reuses cached response (0 extra Redis reads)
        const readsAfterFirst = redisGetCalls;
        const cachedEmptyRes: any = await GET();
        assert.deepStrictEqual(cachedEmptyRes.body, { ok: true, status: null });
        assert.strictEqual(redisGetCalls, readsAfterFirst);

        // 2. After TTL expires, active job overrides overallStatus to running and uses short TTL
        fakeNow += 31_000;
        mockRedisData = {
            overall: 'success',
            metadata: { videoId: 'vid-1', videoTitle: 'Live Test' },
            jobs: { generateScript: 'success', renderScenes: 'running' },
        };
        const runningRes: any = await GET();
        assert.strictEqual(runningRes.headers.get('cache-control'), 'no-store');
        assert.strictEqual(runningRes.body.ok, true);
        assert.strictEqual(runningRes.body.status.overallStatus, 'running');
        assert.strictEqual(runningRes.body.status.jobs.renderScenes, 'running');

        // 2b. Repeat poll within 5s running TTL hits cache
        const readsWhileRunning = redisGetCalls;
        const cachedRunningRes: any = await GET();
        assert.strictEqual(cachedRunningRes.body.status.overallStatus, 'running');
        assert.strictEqual(redisGetCalls, readsWhileRunning);

        // 3. Error response after TTL expires also sets Cache-Control: no-store and is not cached
        fakeNow += 6_000;
        mockRedisData = { overall: null, metadata: {}, jobs: {}, shouldThrow: true };
        const errRes: any = await GET();
        assert.strictEqual(errRes.status, 500);
        assert.strictEqual(errRes.headers.get('cache-control'), 'no-store');
        assert.strictEqual(errRes.body.ok, false);

        // 4. Shared Redis client is reused across all polls
        assert.strictEqual(redisInstances, 1);

        console.log('✅ All pipeline-status real-time API tests passed.');
    } finally {
        Date.now = realDateNow;
    }
}

runTests().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
