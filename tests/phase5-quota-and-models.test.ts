import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
    LONGFORM_MAX_38_FLASH_CALLS,
    estimateRunQuota,
    getModelsForTask,
} from '../shared/config/llm-models';
import {
    DailyQuotaExceededError,
    buildDailyQuotaKey,
    checkAndReserveDailyQuota,
    formatPacificDay,
    isDailyQuotaError,
    markDailyQuotaExhausted,
    type MinimalQuotaRedis,
} from '../shared/services/gemini-rate-limiter';

function makeFakeRedis(): MinimalQuotaRedis {
    const store = new Map<string, string>();
    return {
        async get(k) { return store.get(k) ?? null; },
        async incr(k) {
            const v = Number(store.get(k) || '0') + 1;
            store.set(k, String(v));
            return v;
        },
        async set(k, v) { store.set(k, String(v)); return 'OK'; },
        async expire() { return 1; },
    };
}

async function main() {
    // 1. Task model routing: NO Flash-Lite fallback for script/HTML/thumbnail; NO gemini-2.5-flash anywhere
    for (const task of ['script_generation', 'script_critique_rewrite', 'scene_html', 'scene_html_fallback', 'scene_html_repair', 'thumbnail_design']) {
        const models = getModelsForTask(task, 'gemini-3.5-flash-lite'); // must ignore Flash-Lite override
        assert.deepStrictEqual(models, ['gemini-3.8-flash', 'gemini-3.6-flash'], `Bad model list for ${task}: ${models}`);
    }
    assert.deepStrictEqual(getModelsForTask('video_storyboard'), ['gemini-3.6-flash', 'gemini-3.8-flash']);
    for (const task of ['idea_channel_analysis', 'idea_generation', 'idea_selection', 'series_episodes', 'series_decision', 'comment_reply']) {
        assert.deepStrictEqual(getModelsForTask(task), ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], `Expected Flash-Lite for ${task}`);
    }

    // 2. Pacific midnight day rollover (PST = UTC-8 in December)
    assert.strictEqual(formatPacificDay(new Date('2026-12-27T04:00:00Z')), '2026-12-26');
    assert.strictEqual(formatPacificDay(new Date('2026-12-27T09:00:00Z')), '2026-12-27');
    assert.ok(buildDailyQuotaKey('proj-a', 'gemini-3.8-flash', new Date('2026-12-27T04:00:00Z')).endsWith(':2026-12-26'));

    // 3. Daily quota ledger blocks at limit without backoff
    const redis = makeFakeRedis();
    const now = new Date('2026-12-26T20:00:00Z');
    const r1 = await checkAndReserveDailyQuota('p1', 'gemini-3.8-flash', { redis, now, limitOverride: 2 });
    assert.strictEqual(r1.used, 1);
    const r2 = await checkAndReserveDailyQuota('p1', 'gemini-3.8-flash', { redis, now, limitOverride: 2 });
    assert.strictEqual(r2.used, 2);
    await assert.rejects(
        () => checkAndReserveDailyQuota('p1', 'gemini-3.8-flash', { redis, now, limitOverride: 2 }),
        (err: unknown) => err instanceof DailyQuotaExceededError && err.retryable === false
    );

    // 4. Daily-limit 429 detection vs transient per-minute 429
    assert.strictEqual(isDailyQuotaError(new Error('429 RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel')), true);
    assert.strictEqual(isDailyQuotaError(new Error('429 Too Many Requests: requests per minute exceeded')), false);
    await markDailyQuotaExhausted('p2', 'gemini-3.8-flash', { redis, now });
    await assert.rejects(
        () => checkAndReserveDailyQuota('p2', 'gemini-3.8-flash', { redis, now }),
        (err: unknown) => err instanceof DailyQuotaExceededError
    );

    // 5. Run budget estimator stays <= 15 on 3.8-flash for a 6-scene video + 2 Shorts + 2 repairs + 1 thumb
    const est = estimateRunQuota({ longFormScenes: 6, shortCount: 2, plannedRepairs: 2 });
    assert.strictEqual(est.flash38Calls, 13);
    assert.strictEqual(est.flash36Calls, 3);
    assert.ok(est.withinBudget && est.flash38Calls <= LONGFORM_MAX_38_FLASH_CALLS);

    // 6. Render cache TTL extended to 72h (259200s)
    const clipsSrc = fs.readFileSync(path.resolve('workers/video-scene-renderer/src/lib/actios-to-clips.ts'), 'utf8');
    assert.ok(clipsSrc.includes('redis.expire(cacheKey, 259200)'), 'render_cache:v2 TTL must be 72h');

    // 7. Vercel schedules switched to 3 long-form runs/week (Mon/Wed/Fri)
    const vercel = JSON.parse(fs.readFileSync(path.resolve('website/vercel.json'), 'utf8'));
    assert.strictEqual(vercel.schedules['trigger-youtube'].schedule, '0 0 * * 1,3,5');

    // 8. upload-youtube.ts uses UTC setters for shifted IST math
    const upSrc = fs.readFileSync(path.resolve('.github/scripts/upload-youtube.ts'), 'utf8');
    assert.ok(upSrc.includes('targetIST.setUTCHours(') && upSrc.includes('targetIST.setUTCDate('));

    // 9. ThumbnailComposer reads settings:thumbnail_* and drops gemini-2.5-flash
    const thumbSrc = fs.readFileSync(path.resolve('shared/services/thumbnail-composer.ts'), 'utf8');
    assert.ok(thumbSrc.includes("settings:thumbnail_primary_archetype"));
    assert.ok(thumbSrc.includes("settings:thumbnail_variations_enabled"));
    assert.ok(thumbSrc.includes("settings:thumbnail_active_archetypes"));
    assert.ok(!thumbSrc.includes("'gemini-2.5-flash'"), 'Dead gemini-2.5-flash must be dropped');

    // 10. All bypassed callers now import shared rate limiter & model config
    for (const file of [
        'website/lib/comment-reply/ai-reply-service.ts',
        'workers/comment-reply/src/services/ai-reply-service.ts',
        'website/lib/series-manager/ai-service.ts',
        'shared/services/series-manager/ai-service.ts',
        'workers/idea-selector/src/lib/gemini-idea-generator.ts',
        'shared/services/thumbnail-composer.ts',
    ]) {
        const src = fs.readFileSync(path.resolve(file), 'utf8');
        assert.ok(src.includes('waitForGeminiProjectSlot'), `${file} must call waitForGeminiProjectSlot`);
        assert.ok(src.includes('checkAndReserveDailyQuota'), `${file} must call checkAndReserveDailyQuota`);
        assert.ok(src.includes('getModelsForTask'), `${file} must call getModelsForTask`);
    }

    console.log('✅ phase5-quota-and-models.test.ts passed');
}

main().catch((err) => {
    console.error('❌ phase5-quota-and-models.test.ts failed:', err);
    process.exit(1);
});
