import assert from 'assert';
import Module from 'module';

// Stub puppeteer before importing actios-to-clips so cosmiconfig doesn't walk outside workspace
const origLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'puppeteer') return {};
    return origLoad.call(this, request, parent, isMain);
};

class MockRedis {
    private lists: Map<string, string[]> = new Map();
    private counters: Map<string, number> = new Map();
    public expirations: Map<string, number> = new Map();

    async incr(key: string): Promise<number> {
        const next = (this.counters.get(key) || 0) + 1;
        this.counters.set(key, next);
        return next;
    }

    async decr(key: string): Promise<number> {
        const next = (this.counters.get(key) || 0) - 1;
        this.counters.set(key, next);
        return next;
    }

    async set(key: string, value: string): Promise<'OK'> {
        this.counters.set(key, Number(value));
        return 'OK';
    }

    async lrange(key: string, start: number, stop: number): Promise<string[]> {
        const list = this.lists.get(key) || [];
        return stop === -1 ? [...list.slice(start)] : [...list.slice(start, stop + 1)];
    }

    async rpush(key: string, ...values: string[]): Promise<number> {
        const list = this.lists.get(key) || [];
        list.push(...values);
        this.lists.set(key, list);
        return list.length;
    }

    async lset(key: string, index: number, value: string): Promise<'OK'> {
        const list = this.lists.get(key) || [];
        if (index < 0 || index >= list.length) throw new Error('index out of range');
        list[index] = value;
        return 'OK';
    }

    async del(key: string): Promise<number> {
        return this.lists.delete(key) ? 1 : 0;
    }

    async expire(key: string, seconds: number): Promise<number> {
        this.expirations.set(key, seconds);
        return 1;
    }
}

async function runTests() {
    const { ClipsRenderService } = await import('../workers/video-scene-renderer/src/lib/actios-to-clips');
    const proto = ClipsRenderService.prototype as any;
    const key = 'pipeline:status:sceneUrls';
    const jobId = 'vid-abc';
    const ctx = { jobId, isShort: false };

    // 1. Prune stale URLs from a previous videoId while preserving current videoId URLs
    const redis = new MockRedis();
    await redis.rpush(
        key,
        'https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/vid-old_scene_scene-1.mp4',
        `https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/${jobId}_scene_scene-1.mp4`,
        `https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/${jobId}_scene_scene-10.mp4`,
    );
    await proto.pruneStaleSceneUrls.call(ctx, redis);
    assert.deepStrictEqual(await redis.lrange(key, 0, -1), [
        `https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/${jobId}_scene_scene-1.mp4`,
        `https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/${jobId}_scene_scene-10.mp4`,
    ]);

    // 2. Cache hit for existing exact URL does not duplicate
    await proto.recordSceneUrl.call(
        ctx,
        redis,
        'scene-1',
        `https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/${jobId}_scene_scene-1.mp4`
    );
    assert.strictEqual((await redis.lrange(key, 0, -1)).length, 2);

    // 3. Re-rendered scene updates in-place without matching scene-10
    await proto.recordSceneUrl.call(
        ctx,
        redis,
        'scene-1',
        `https://res.cloudinary.com/demo/video/upload/v2/video-gen/scenes/${jobId}_scene_scene-1.mp4`
    );
    assert.deepStrictEqual(await redis.lrange(key, 0, -1), [
        `https://res.cloudinary.com/demo/video/upload/v2/video-gen/scenes/${jobId}_scene_scene-1.mp4`,
        `https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/${jobId}_scene_scene-10.mp4`,
    ]);

    // 4. Newly rendered scene appends at end
    await proto.recordSceneUrl.call(
        ctx,
        redis,
        'scene-2',
        `https://res.cloudinary.com/demo/video/upload/v2/video-gen/scenes/${jobId}_scene_scene-2.mp4`
    );
    assert.deepStrictEqual(await redis.lrange(key, 0, -1), [
        `https://res.cloudinary.com/demo/video/upload/v2/video-gen/scenes/${jobId}_scene_scene-1.mp4`,
        `https://res.cloudinary.com/demo/video/upload/v1/video-gen/scenes/${jobId}_scene_scene-10.mp4`,
        `https://res.cloudinary.com/demo/video/upload/v2/video-gen/scenes/${jobId}_scene_scene-2.mp4`,
    ]);

    // 5. Short renders never touch pipeline:status:sceneUrls
    await proto.recordSceneUrl.call(
        { jobId, isShort: true },
        redis,
        'scene-3',
        `https://res.cloudinary.com/demo/video/upload/v2/video-gen/scenes/${jobId}_scene_scene-3.mp4`
    );
    assert.strictEqual((await redis.lrange(key, 0, -1)).length, 3);

    // 6. Parallel matrix mode skips shared pipeline:status:sceneUrls mutations
    await proto.recordSceneUrl.call(
        { jobId, isShort: false, skipSharedSceneList: true },
        redis,
        'scene-4',
        `https://res.cloudinary.com/demo/video/upload/v2/video-gen/scenes/${jobId}_scene_scene-4.mp4`
    );
    await proto.pruneStaleSceneUrls.call({ jobId: 'vid-other', isShort: false, skipSharedSceneList: true }, redis);
    assert.strictEqual((await redis.lrange(key, 0, -1)).length, 3);

    // 7. Cross-runner Redis visual-fix cap enforces maxFixes=2 across parallel scene jobs
    const fixCtx = { jobId, visualFixesUsed: 0 };
    const grants = await Promise.all([
        proto.reserveVisualFixSlot.call(fixCtx, 2, redis),
        proto.reserveVisualFixSlot.call(fixCtx, 2, redis),
        proto.reserveVisualFixSlot.call(fixCtx, 2, redis),
        proto.reserveVisualFixSlot.call(fixCtx, 2, redis),
    ]);
    assert.strictEqual(grants.filter(Boolean).length, 2, 'Only 2 visual fix slots may be granted');
    await proto.releaseVisualFixSlot.call(fixCtx, redis);
    assert.strictEqual(await proto.reserveVisualFixSlot.call(fixCtx, 2, redis), true, 'Released slot must be reusable');

    console.log('✅ All scene render rerun state tests passed!');
}

runTests().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
