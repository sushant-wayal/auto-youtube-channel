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

class MockRedis {
    async get(key: string) {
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
    const { GET } = await import('../website/app/api/pipeline-status/route');

    // 1. Empty state still sets Cache-Control: no-store
    mockRedisData = { overall: null, metadata: {}, jobs: {} };
    const emptyRes: any = await GET();
    assert.strictEqual(emptyRes.headers.get('cache-control'), 'no-store');
    assert.deepStrictEqual(emptyRes.body, { ok: true, status: null });

    // 2. Active job overrides overallStatus to running and disables caching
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

    // 3. Error response also sets Cache-Control: no-store
    mockRedisData = { overall: null, metadata: {}, jobs: {}, shouldThrow: true };
    const errRes: any = await GET();
    assert.strictEqual(errRes.status, 500);
    assert.strictEqual(errRes.headers.get('cache-control'), 'no-store');
    assert.strictEqual(errRes.body.ok, false);

    console.log('✅ All pipeline-status real-time API tests passed.');
}

runTests().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
