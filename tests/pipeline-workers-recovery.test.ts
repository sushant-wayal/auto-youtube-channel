import assert from 'assert';
import Module from 'module';
import path from 'path';
import { hashText } from '../shared/progress/tracker';

// Intercept ioredis, cloudinary, and googleapis for deterministic worker recovery tests
let youtubeInsertCalls = 0;
let youtubeThumbSetCalls = 0;
let geminiTtsCalls = 0;
let f5BatchCalls = 0;

class MockRedisApi {
    static store = {
        kv: new Map<string, string>(),
        hashes: new Map<string, Map<string, string>>(),
        lists: new Map<string, string[]>(),
    };
    async get(k: string) { return MockRedisApi.store.kv.get(k) ?? null; }
    async set(k: string, v: string) { MockRedisApi.store.kv.set(k, v); return 'OK'; }
    async del(...ks: string[]) {
        let c = 0;
        for (const k of ks) {
            if (MockRedisApi.store.kv.delete(k) || MockRedisApi.store.hashes.delete(k) || MockRedisApi.store.lists.delete(k)) c++;
        }
        return c;
    }
    async expire() { return 1; }
    async hset(k: string, fOrObj: any, v?: any) {
        let h = MockRedisApi.store.hashes.get(k);
        if (!h) { h = new Map(); MockRedisApi.store.hashes.set(k, h); }
        if (typeof fOrObj === 'string') h.set(fOrObj, v ?? '');
        else for (const [kf, vf] of Object.entries(fOrObj)) h.set(kf, String(vf));
        return 1;
    }
    async hget(k: string, f: string) { return MockRedisApi.store.hashes.get(k)?.get(f) ?? null; }
    async hgetall(k: string) {
        const h = MockRedisApi.store.hashes.get(k);
        const out: Record<string, string> = {};
        h?.forEach((v, kf) => { out[kf] = v; });
        return out;
    }
    async lrange(k: string, start: number, stop: number) {
        const list = MockRedisApi.store.lists.get(k) || [];
        return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
    }
    async rpush(k: string, ...vals: string[]) {
        const list = MockRedisApi.store.lists.get(k) || [];
        list.push(...vals);
        MockRedisApi.store.lists.set(k, list);
        return list.length;
    }
    async quit() { return 'OK'; }
}

const origLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'ioredis') return MockRedisApi;
    if (request === 'next/server') {
        return {
            NextRequest: class {
                headers: Headers;
                url: string;
                private bodyData: any;
                constructor(url: string, init?: { headers?: Record<string, string>; body?: any }) {
                    this.url = url;
                    this.headers = new Headers(init?.headers || {});
                    this.bodyData = init?.body;
                }
                async json() { return this.bodyData; }
            },
            NextResponse: {
                json(body: unknown, init?: { status?: number; headers?: Record<string, string> }) {
                    return { body, status: init?.status ?? 200, headers: new Headers(init?.headers) };
                },
            },
        };
    }
    if (request === 'googleapis') {
        return {
            google: {
                auth: { OAuth2: class { setCredentials() {} } },
                youtube: () => ({
                    videos: {
                        insert: async () => { youtubeInsertCalls++; return { data: { id: 'yt-new-123' } }; },
                    },
                    thumbnails: {
                        set: async () => { youtubeThumbSetCalls++; return { data: {} }; },
                    },
                    playlists: { list: async () => ({ data: { items: [] } }), insert: async () => ({ data: {} }) },
                    playlistItems: { insert: async () => ({ data: {} }) },
                }),
            },
        };
    }
    if (request.startsWith('@/')) {
        const resolved = path.resolve(__dirname, '../website', request.slice(2));
        return origLoad.call(this, resolved, parent, isMain);
    }
    return origLoad.call(this, request, parent, isMain);
};

async function testVoiceoverF5OnlyRetryReusesCheckpoints() {
    console.log('🧪 Test 1: Voiceover is F5-only (ignores gemini setting), retries F5, and reuses checkpoints...');
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.CLOUDINARY_CLOUD_NAME = 'demo';
    process.env.CLOUDINARY_API_KEY = 'k';
    process.env.CLOUDINARY_API_SECRET = 's';
    process.env.GEMINI_API_KEY_1 = 'g1';
    process.env.GEMINI_API_KEY_2 = 'g2';
    process.env.VOICEOVER_PROVIDER = 'gemini'; // Must be ignored in favor of F5-only

    const GeminiTTSService = (await import('../workers/voice-over-generation/src/lib/gemini/gemini-tts-service')).default;
    const F5TTSService = (await import('../workers/voice-over-generation/src/lib/f5/f5-tts-service')).default;
    const { generateVoiceOvers } = await import('../workers/voice-over-generation/src/index');

    const origGeminiGen = GeminiTTSService.prototype.generateNarrationAudios;
    const origF5Gen = F5TTSService.prototype.generateNarrationAudios;

    const events: string[] = [];
    geminiTtsCalls = 0;
    f5BatchCalls = 0;

    GeminiTTSService.prototype.generateNarrationAudios = async function () {
        geminiTtsCalls++;
        throw new Error('Gemini TTS must never be called');
    };

    // Attempt 1 succeeds on scene 0, fails on scene 1; attempt 2 receives scene 0 checkpoint.
    F5TTSService.prototype.generateNarrationAudios = async function (_jobId, narrations, _dir, opts) {
        f5BatchCalls++;
        if (f5BatchCalls === 1) {
            const h0 = hashText(narrations[0]);
            await opts?.onProgress?.({ type: 'scene_done', index: 0, total: narrations.length, provider: 'f5', url: 'https://cdn/s0.wav', textHash: h0 });
            throw new Error('Transient F5 failure on scene 2');
        }
        assert.strictEqual(opts?.checkpoints?.[0]?.url, 'https://cdn/s0.wav', 'Retry must receive scene 0 checkpoint');
        assert.strictEqual(opts?.checkpoints?.[1], undefined, 'Scene 1 must not be checkpointed yet');
        const h1 = hashText(narrations[1]);
        await opts?.onProgress?.({ type: 'scene_done', index: 1, total: narrations.length, provider: 'f5', url: 'https://cdn/s1.wav', textHash: h1 });
        return ['https://cdn/s0.wav', 'https://cdn/s1.wav'];
    };

    try {
        const res = await generateVoiceOvers({
            perSceneNarration: ['Scene one narration', 'Scene two narration'],
            videoId: 'vid-vo-f5-retry',
            onProgress: (ev) => { events.push(ev.type); },
        });
        assert.strictEqual(geminiTtsCalls, 0, 'Gemini TTS must never be invoked');
        assert.strictEqual(f5BatchCalls, 2);
        assert.strictEqual(res.providerUsed, 'f5');
        assert.strictEqual(res.fallbackUsed, false);
        assert.deepStrictEqual(res.urls, ['https://cdn/s0.wav', 'https://cdn/s1.wav']);
        assert(events.includes('scene_retrying'));
    } finally {
        GeminiTTSService.prototype.generateNarrationAudios = origGeminiGen;
        F5TTSService.prototype.generateNarrationAudios = origF5Gen;
    }
}

async function testYouTubeCheckpointIdempotency() {
    console.log('🧪 Test 2: YouTube upload skips videos.insert when resuming from existingYoutubeId checkpoint...');
    process.env.YT_CLIENT_ID = 'id';
    process.env.YT_CLIENT_SECRET = 'sec';
    process.env.YT_REFRESH_TOKEN = 'ref';

    const { YouTubeService } = await import('../workers/youtube-upload/src/services/youtube-service');
    const svc = new YouTubeService() as any;
    const origDownload = svc.downloadFile;
    svc.downloadFile = async (_url: string, outPath: string) => {
        const fs = await import('fs');
        await fs.promises.writeFile(outPath, Buffer.from('thumb-bytes'));
    };

    youtubeInsertCalls = 0;
    youtubeThumbSetCalls = 0;

    try {
        const id = await svc.upload({
            jobId: 'yt-cp',
            videoUrl: 'https://cdn/final.mp4',
            thumbnailUrl: 'https://cdn/thumb.jpg',
            title: 'Test Video',
            description: 'Desc',
            existingYoutubeId: 'yt-existing-999',
            thumbnailAlreadySet: false,
        });
        assert.strictEqual(id, 'yt-existing-999');
        assert.strictEqual(youtubeInsertCalls, 0, 'Must NOT call videos.insert again when existingYoutubeId checkpoint exists');
        assert.strictEqual(youtubeThumbSetCalls, 1, 'Must attach thumbnail if thumbnailAlreadySet is false');
    } finally {
        svc.downloadFile = origDownload;
    }
}

async function testStaleRunWebhookIsolation() {
    console.log('🧪 Test 3: Older run webhook does not clobber active newer run in /api/pipeline-status...');
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.PIPELINE_WEBHOOK_SECRET = 'sec-123';

    MockRedisApi.store.kv.clear();
    MockRedisApi.store.hashes.clear();
    MockRedisApi.store.lists.clear();

    // Active run is run-200
    await MockRedisApi.store.kv.set('pipeline:active_run_id', 'run-200');
    await MockRedisApi.store.kv.set('pipeline:status:overall', 'running');
    const r200 = new Map<string, string>();
    r200.set('runId', 'run-200');
    r200.set('videoId', 'vid-200');
    r200.set('videoTitle', 'Active Run 200');
    r200.set('overallStatus', 'running');
    MockRedisApi.store.hashes.set('pipeline:run:run-200:meta', r200);

    const { POST, GET } = await import('../website/app/api/pipeline-status/route');

    // Legacy metadata left over from run-100 must NOT leak into run-200 GET response
    const legacyMeta = new Map<string, string>();
    legacyMeta.set('runId', 'run-100');
    legacyMeta.set('videoUrl', 'https://cdn/old-run-100.mp4');
    legacyMeta.set('youtubeId', 'yt-old-100');
    MockRedisApi.store.hashes.set('pipeline:status:metadata', legacyMeta);

    // Delayed failure webhook arrives for old run-100
    const oldWebhookReq = {
        headers: new Headers({ authorization: 'Bearer sec-123' }),
        json: async () => ({
            runId: 'run-100',
            attempt: 1,
            overallStatus: 'failure',
            videoId: 'vid-100',
            videoTitle: 'Old Run 100',
            jobs: { generateScript: 'failure' },
        }),
    } as any;
    const postRes: any = await POST(oldWebhookReq);
    assert.strictEqual(postRes.status, 200);

    // Active run-200 must remain running and must NOT inherit old run-100 links!
    const getRes: any = await GET();
    assert.strictEqual(getRes.body.status.runId, 'run-200');
    assert.strictEqual(getRes.body.status.overallStatus, 'running');
    assert.strictEqual(getRes.body.status.videoTitle, 'Active Run 200');
    assert.strictEqual(getRes.body.status.progress.runId, 'run-200');
    assert.strictEqual(getRes.body.status.videoUrl, null, 'Must not leak videoUrl from older run-100');
    assert.strictEqual(getRes.body.status.youtubeId, null, 'Must not leak youtubeId from older run-100');
}

async function main() {
    await testVoiceoverF5OnlyRetryReusesCheckpoints();
    await testYouTubeCheckpointIdempotency();
    await testStaleRunWebhookIsolation();
    console.log('\n🎉 ALL WORKER RECOVERY & ISOLATION TESTS PASSED!');
}

main().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
