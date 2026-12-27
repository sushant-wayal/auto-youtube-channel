import assert from 'assert';
import Module from 'module';
import path from 'path';

class MockRedis {
    kv = new Map<string, string>();
    hashes = new Map<string, Record<string, string>>();
    setCalls = 0;

    async get(key: string) {
        return this.kv.get(key) ?? null;
    }
    async set(key: string, val: string) {
        this.setCalls++;
        this.kv.set(key, val);
        return 'OK';
    }
    async del(key: string) {
        return this.kv.delete(key) ? 1 : 0;
    }
    async hget(key: string, field: string) {
        return this.hashes.get(key)?.[field] ?? null;
    }
    async hset(key: string, fieldOrObj: string | Record<string, string>, val?: string) {
        this.setCalls++;
        const h = this.hashes.get(key) || {};
        if (typeof fieldOrObj === 'string') {
            h[fieldOrObj] = val ?? '';
        } else {
            Object.assign(h, fieldOrObj);
        }
        this.hashes.set(key, h);
        return 1;
    }
    async hdel() {
        return 1;
    }
    async hgetall(key: string) {
        return { ...(this.hashes.get(key) || {}) };
    }
    async lrange() {
        return [];
    }
    async expire() {
        return 1;
    }
    async quit() {
        return 'OK';
    }
}

let lastRedis: MockRedis | null = null;
const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'ioredis') {
        return function () {
            lastRedis = new MockRedis();
            return lastRedis;
        };
    }
    if (request === 'next/server') {
        return {
            NextRequest: class {},
            NextResponse: {
                json: (body: unknown, init?: { status?: number }) => ({
                    status: init?.status ?? 200,
                    json: async () => body,
                }),
            },
        };
    }
    if (request === '@/lib/pipeline-progress/live-notifier') {
        return { sendLivePipelineUpdate: async () => ({ ok: true, sent: false }) };
    }
    return originalLoad.call(this, request, parent, isMain);
};

const { POST } = require(path.resolve(__dirname, '../website/app/api/rerun-failed-jobs/route.ts'));

function jsonRes(body: unknown, status: number): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function makeReq(runId: string) {
    return { json: async () => ({ runId }) };
}

async function run() {
    process.env.GITHUB_TOKEN = 'test-token';
    process.env.REDIS_URL = 'redis://localhost:6379';
    const origFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;
    // Speed up polling sleep in tests only
    (globalThis as any).setTimeout = (fn: () => void) => origSetTimeout(fn, 1);

    try {
        // 1. Happy path: 1 POST, no GET status check
        let calls: string[] = [];
        globalThis.fetch = async (url, init) => {
            calls.push(`${init?.method || 'GET'} ${url}`);
            return jsonRes({}, 201);
        };
        const r1 = await POST(makeReq('101'));
        assert.strictEqual(r1.status, 200);
        assert.strictEqual(calls.length, 1);

        // 2. 403 while run is in_progress -> transitions to completed -> retries POST -> succeeds
        calls = [];
        let postCount = 0;
        let getCount = 0;
        globalThis.fetch = async (url, init) => {
            const method = init?.method || 'GET';
            calls.push(`${method} ${url}`);
            if (method === 'POST') {
                postCount++;
                return postCount === 1 ? jsonRes({ message: 'This workflow is already running' }, 403) : jsonRes({}, 201);
            }
            getCount++;
            return jsonRes({ status: getCount === 1 ? 'in_progress' : 'completed' }, 200);
        };
        const r2 = await POST(makeReq('102'));
        assert.strictEqual(r2.status, 200);
        assert.strictEqual(postCount, 2, 'Should retry rerun POST once run completes');
        assert.strictEqual(getCount, 2);

        // 3. Real 403 on already-completed run -> returns 403 immediately with no retry
        postCount = 0;
        getCount = 0;
        globalThis.fetch = async (_url, init) => {
            if ((init?.method || 'GET') === 'POST') {
                postCount++;
                return jsonRes({ message: 'Resource not accessible by integration' }, 403);
            }
            getCount++;
            return jsonRes({ status: 'completed' }, 200);
        };
        const r3 = await POST(makeReq('103'));
        const b3 = await r3.json();
        assert.strictEqual(r3.status, 403);
        assert.strictEqual(b3.error, 'Resource not accessible by integration');
        assert.strictEqual(postCount, 1, 'Must not retry when run is already completed');
        assert.strictEqual(lastRedis?.setCalls, 0, 'Must not mutate Redis on failure');

        // 4. 403 while run stays in_progress past deadline -> returns 409 retryable, leaves Redis untouched
        const origNow = Date.now;
        let fakeNow = 1_000_000;
        Date.now = () => {
            fakeNow += 4_000;
            return fakeNow;
        };
        try {
            postCount = 0;
            globalThis.fetch = async (_url, init) => {
                if ((init?.method || 'GET') === 'POST') {
                    postCount++;
                    return jsonRes({ message: 'This workflow is already running' }, 403);
                }
                return jsonRes({ status: 'in_progress' }, 200);
            };
            const r4 = await POST(makeReq('104'));
            const b4 = await r4.json();
            assert.strictEqual(r4.status, 409);
            assert.strictEqual(b4.retryable, true);
            assert.strictEqual(postCount, 1);
            assert.strictEqual(lastRedis?.setCalls, 0, 'Must not mutate Redis while still in progress');
        } finally {
            Date.now = origNow;
        }

        console.log('✅ All rerun-failed-jobs 403 handling tests passed');
    } finally {
        globalThis.fetch = origFetch;
        globalThis.setTimeout = origSetTimeout;
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
