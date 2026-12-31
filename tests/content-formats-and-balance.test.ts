import assert from 'assert';
import fs from 'fs';
import {
    FORMAT_REGISTRY as SHARED_REGISTRY,
    SPECIAL_FORMATS as SHARED_SPECIAL,
    buildSourcesDescriptionBlock,
    canonicalizeResearchKey,
    classifyQueueBucket,
    parseQueueIdeaItem,
    pickNextBalancedBucket,
} from '../shared/services/content-formats';
import {
    FORMAT_REGISTRY as WEB_REGISTRY,
    SPECIAL_FORMATS as WEB_SPECIAL,
} from '../website/lib/pipeline/content-formats';
import ScriptGenerationService from '../website/lib/pipeline/script-generation';
import { SceneHtmlGenerationService } from '../website/lib/scene-html/scene-html-generation';
import { pickBackgroundTrack } from '../workers/video-assembler/src/lib/assests/music-branding';
import {
    isResearchOnCooldown,
    stripHtmlToText,
} from '../workers/idea-selector/src/lib/research-grounder';

async function main() {
    // 1. Exactly 4 special formats (showdown and myth_lab excluded), synced between shared/ and website/
    assert.deepStrictEqual([...SHARED_SPECIAL], ['postmortem', 'origin_story', 'field_notes', 'viewer_mailbag']);
    assert.deepStrictEqual([...WEB_SPECIAL], [...SHARED_SPECIAL]);
    for (const id of ['standalone', ...SHARED_SPECIAL] as const) {
        assert.strictEqual(WEB_REGISTRY[id].label, SHARED_REGISTRY[id].label);
        assert.strictEqual(WEB_REGISTRY[id].sceneTheme, SHARED_REGISTRY[id].sceneTheme);
        assert.strictEqual(WEB_REGISTRY[id].scriptDirective, SHARED_REGISTRY[id].scriptDirective);
        assert.strictEqual(WEB_REGISTRY[id].visualDirective, SHARED_REGISTRY[id].visualDirective);
    }

    // 2. Backwards-compatible queue item parsing
    const legacy = parseQueueIdeaItem('How io_uring actually works');
    assert.strictEqual(legacy.topic, 'How io_uring actually works');
    assert.strictEqual(classifyQueueBucket(legacy), 'standalone');
    assert.strictEqual(legacy.format, 'standalone');

    const series = parseQueueIdeaItem(JSON.stringify({
        topic: 'MVCC Internals',
        isSeries: true,
        seriesContext: { seriesId: 'pg', seriesTitle: 'Postgres Deep Dive', episodeId: 'ep-1', topic: 'MVCC Internals' },
    }));
    assert.strictEqual(classifyQueueBucket(series), 'series');

    const fmt = parseQueueIdeaItem(JSON.stringify({
        topic: 'Cloudflare BGP Route Leak',
        format: 'postmortem',
        sourceUrls: ['https://blog.cloudflare.com/bgp-leak'],
    }));
    assert.strictEqual(classifyQueueBucket(fmt), 'format');
    assert.strictEqual(fmt.format, 'postmortem');

    // 3. 3-bucket balancer maintains approx equal distribution
    const counts = { standalone: 0, series: 0, format: 0 };
    let last: 'standalone' | 'series' | 'format' | null = null;
    for (let i = 0; i < 9; i++) {
        const next = pickNextBalancedBucket(counts, ['standalone', 'series', 'format'], last);
        assert.ok(next);
        counts[next]++;
        last = next;
    }
    assert.deepStrictEqual(counts, { standalone: 3, series: 3, format: 3 });

    // 4. Canonical research key + 14-day cooldown dedupe
    const k1 = canonicalizeResearchKey('https://www.blog.cloudflare.com/outage/?utm_source=hn&ref=123#top');
    const k2 = canonicalizeResearchKey('http://blog.cloudflare.com/outage/');
    assert.strictEqual(k1, k2);
    const yt1 = canonicalizeResearchKey('https://www.youtube.com/watch?v=abc123&utm_medium=share');
    const yt2 = canonicalizeResearchKey('https://youtube.com/watch?v=xyz789');
    assert.notStrictEqual(yt1, yt2, 'Meaningful query param v= must be preserved');
    assert.strictEqual(isResearchOnCooldown([k2], new Set([k1])), true);

    // 5. HTML text stripper & Sources description block
    const clean = stripHtmlToText('<nav>menu</nav><script>var x=1;</script><p>Root &amp; cause <b>found</b>.</p>');
    assert.strictEqual(clean, 'Root & cause found.');
    const sourcesBlock = buildSourcesDescriptionBlock(
        [{ url: 'https://blog.cloudflare.com/outage/?utm_source=hn', title: 'Cloudflare Postmortem' }],
        ['https://blog.cloudflare.com/outage/', 'https://news.ycombinator.com/item?id=123']
    );
    assert.strictEqual(sourcesBlock.split('\n').length, 3, 'Duplicate URL must be deduplicated');
    assert.ok(sourcesBlock.includes('Sources & Further Reading:'));

    // 6. Format-aware script prompt injects directive, evidence, honesty rule & light theme for origin_story
    const scriptSvc = Object.create(ScriptGenerationService.prototype) as any;
    const originPrompt: string = scriptSvc.buildScriptPrompt(
        'Why Unix timestamps started in 1970',
        10,
        'ai',
        undefined,
        'tech',
        undefined,
        ['surprising_result', 'question'],
        {
            format: 'origin_story',
            evidenceDossier: [
                {
                    url: 'https://example.com/unix-epoch',
                    title: 'Unix Epoch History',
                    sourceType: 'rfc',
                    publishedAt: '1971-11-03',
                    excerpt: 'Early Unix manuals counted 60 Hz ticks in a 32-bit integer.',
                },
            ],
        }
    );
    assert.ok(originPrompt.includes('SHOW FORMAT: ORIGIN STORY'));
    assert.ok(originPrompt.includes('Unix Epoch History'));
    assert.ok(originPrompt.includes('EDITORIAL HONESTY'));
    assert.ok(originPrompt.includes('"sceneTheme": "light"'));

    // 7. Visual prompt override applies for special formats, stays clean for standalone
    const htmlSvc = Object.create(SceneHtmlGenerationService.prototype) as any;
    const originDirect: string = htmlSvc.buildDirectHtmlPrompt({
        narration: 'Early Unix counted ticks.',
        duration: 20,
        format: 'origin_story',
    });
    const standaloneDirect: string = htmlSvc.buildDirectHtmlPrompt({
        narration: 'Cache misses hit disk.',
        duration: 20,
        format: 'standalone',
    });
    assert.ok(originDirect.includes('LIGHT ARCHIVAL EDITORIAL'));
    assert.ok(!standaloneDirect.includes('SHOW VISUAL IDENTITY'));

    // 8. Background music stays locked to track2.mp3 across all videos
    const trackPath = pickBackgroundTrack('vid-test');
    assert.ok(fs.existsSync(trackPath), `Resolved track must exist: ${trackPath}`);
    assert.ok(trackPath.endsWith('track2.mp3'), `Expected locked track2.mp3, got: ${trackPath}`);

    console.log('✅ content-formats-and-balance.test.ts passed');
}

main().catch(err => {
    console.error('❌ content-formats-and-balance.test.ts failed:', err);
    process.exit(1);
});
